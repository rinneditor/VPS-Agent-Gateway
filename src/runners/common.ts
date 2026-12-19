import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import type { OAuthCodeRelay } from "../browser/manager.js";
import { buildCleanChildEnv, GatewayError } from "../security/guard.js";
import type { ChildEnvOptions } from "../security/guard.js";
import { AUTHORIZATION_CODE, createLoginCallback, loginAuthorization } from "../security/oauth.js";
import type { LoginCallbackHandler } from "../security/oauth.js";
import type { Profile } from "../security/profiles.js";
import type {
  CliId, LoginCallbackSpec, LoginStreamEvent, McpBridge, ProfileAuthStatus, RunChatRequest, RunnerInfo, RunStreamEvent,
} from "../sdk/protocol.js";
import { capture, ndjson, spawnManaged } from "./process.js";
import type { Command, Executor } from "./process.js";

export type JsonRecord = Record<string, unknown>;
export const record = (value: unknown): JsonRecord =>
  value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {};
export const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
export const string = (value: unknown): string | undefined => typeof value === "string" && value
  ? value : undefined;
export const count = (value: unknown): number | undefined => typeof value === "number" &&
  Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export function parseRecord(text: string): JsonRecord {
  try { return record(JSON.parse(text)); } catch { return {}; }
}

export interface RunnerOptions extends Omit<ChildEnvOptions, "home"> {
  // Version probes also use an isolated HOME.
  probeHome: string;
  execute?: Executor;
  authPollMs?: number;
}

export type LoginContext = {
  signal: AbortSignal;
  emit(event: LoginStreamEvent): void;
} & (
  | { mode: "remote-browser"; openUrlViaCdp(url: string, signal: AbortSignal): Promise<OAuthCodeRelay | void> }
  | { mode: "client-proxy" | "client-browser"; onAuthUrl(url: string, callback: LoginCallbackSpec, submit: LoginCallbackHandler): void }
);

export interface RunContext {
  grantId?: string;
  signal: AbortSignal;
  cwd: string;
  sink: RunSink;
}

export interface RunSink {
  session(id: unknown): void;
  emit(event: RunDetail): void;
  fail(...details: unknown[]): void;
}

function redactValue(value: unknown, secret: string, depth = 4): unknown {
  if (!secret || depth < 0) return value;
  if (typeof value === "string") return value.split(secret).join("[redacted]");
  if (Array.isArray(value)) return value.slice(0, 32).map(item => redactValue(item, secret, depth - 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).slice(0, 64).map(([key, item]) =>
      [key, redactValue(item, secret, depth - 1)]));
  }
  return value;
}

export function redactRunSink(sink: RunSink, secret?: string): RunSink {
  if (!secret) return sink;
  return {
    session: sink.session,
    emit(event) { sink.emit(redactValue(event, secret) as RunDetail); },
    fail(...details) { sink.fail(...details.map(value => redactValue(value, secret))); },
  };
}

export type RunDetail = Extract<RunStreamEvent, { type: "thinking" | "text_delta" |
  "tool_call" | "tool_result" | "usage" }>;

export interface CliRunner {
  detect(): Promise<RunnerInfo>;
  authStatus(profile: Profile, signal?: AbortSignal): Promise<ProfileAuthStatus>;
  startLogin(profile: Profile, ctx: LoginContext): Promise<ProfileAuthStatus>;
  run(profile: Profile, req: RunChatRequest, ctx: RunContext): Promise<void>;
}

export function emitDelta(sink: RunSink, type: "text_delta" | "thinking", value: unknown): boolean {
  const delta = string(value);
  if (!delta) return false;
  sink.emit({ type, delta });
  return true;
}

export function emitUsage(sink: RunSink, value: unknown): void {
  const usage = record(value);
  const inputTokens = count(usage.input_tokens);
  const outputTokens = count(usage.output_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return;
  const cacheReadTokens = count(usage.cache_read_input_tokens ?? usage.cached_input_tokens ??
    usage.cache_read_tokens);
  sink.emit({ type: "usage", inputTokens, outputTokens, cacheReadTokens });
}

export function maskedAccount(value: unknown): string | null {
  const account = string(value)?.trim();
  if (!account) return null;
  const first = account.match(/^[a-z0-9]/i)?.[0];
  return first ? first + "***" : "***";
}

export function authStatus(status: ProfileAuthStatus["status"], account?: unknown): ProfileAuthStatus {
  return { status, accountHint: maskedAccount(account), updatedAt: Date.now() };
}

export function commandFor(options: RunnerOptions, profile: Profile, bin: string, args: string[],
                           signal?: AbortSignal): Command {
  return { bin, args, signal, cwd: profile.emptyCwd, env: buildCleanChildEnv({ ...options, home: profile.home }) };
}

export async function detect(options: RunnerOptions, cli: CliId, bin: string, images: boolean): Promise<RunnerInfo> {
  try {
    const reply = await capture(options.execute ?? spawnManaged, {
      bin, args: ["--version"], cwd: options.probeHome,
      env: buildCleanChildEnv({ ...options, home: options.probeHome }),
    }, 3500);
    const version = (reply.stdout + "\n" + reply.stderr).match(/\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/)?.[0];
    if (reply.code === 0) return { cli, images, available: true, version: version ?? null };
    return { cli, images, available: false, version: null, unavailableReason: "probe-failed" };
  } catch (error) {
    return { cli, images, available: false, version: null,
      unavailableReason: (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "not-found" : "probe-failed" };
  }
}

export async function withRunFiles<T>(profile: Profile, run: (put: (name: string, data: string | Buffer) =>
  Promise<string>) => Promise<T>): Promise<T> {
  let folder: string | undefined;
  async function put(name: string, data: string | Buffer): Promise<string> {
    folder ??= await mkdtemp(join(profile.tmp, "run-"));
    const path = join(folder, name);
    await writeFile(path, data, { mode: 0o600, flag: "wx" });
    return path;
  }
  try {
    return await run(put);
  } finally {
    if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function httpBridge(bridge: McpBridge): { url: string; headers: { Authorization: string } } {
  return { url: bridge.url, headers: { Authorization: "Bearer " + bridge.token } };
}

export function stdinPrompt(req: RunChatRequest): string {
  return req.systemPrompt ? "Instructions:\n" + req.systemPrompt + "\n\nUser message:\n" + req.message : req.message;
}

const CLI_FAILURES = [
  [/\b(?:not[\s_-]+logged[\s_-]+in|not[\s_-]+authenticated|unauthenticated|authentication[\s_-]+(?:is[\s_-]+)?required|login[\s_-]+required|token[\s_-]+(?:has[\s_-]+)?expired|expired[\s_-]+(?:oauth[\s_-]+)?token|invalid_grant)\b|\boauth\b[^\r\n]{0,64}\bexpired\b/i,
    "CLI_AUTH_EXPIRED", "The agent CLI requires account authorization. Sign in to the profile and try again."],
  [/\b(?:rate[\s_-]+limit|quota[\s_-]+(?:is[\s_-]+)?exceeded|usage[\s_-]+limit|insufficient_quota|too[\s_-]+many[\s_-]+requests)\b/i,
    "CLI_QUOTA_EXCEEDED", "The agent CLI reached a usage quota or rate limit."],
  [/\b(?:model[\s_-]+not[\s_-]+found|unknown[\s_-]+model|invalid[\s_-]+model|unsupported[\s_-]+model)\b/i,
    "CLI_MODEL_UNAVAILABLE", "The requested model is unavailable for the agent CLI."],
  [/\b(?:(?:session|conversation|thread)[\s_-]+not[\s_-]+found|cannot[\s_-]+resume)\b/i,
    "CLI_SESSION_NOT_FOUND", "The agent CLI could not resume the requested session."],
] as const;
const FAILURE_TAIL_BYTES = 8 * 1024;

export function classifyCliFailure(stderrAndErrorText: string): GatewayError {
  const text = stripVTControlCharacters(stderrAndErrorText);
  for (const [pattern, code, message] of CLI_FAILURES) {
    if (pattern.test(text)) return new GatewayError(502, code, message);
  }
  return new GatewayError(502, "CLI_RUN_FAILED", "The agent CLI could not finish the run.");
}

export async function streamRun(execute: Executor, command: Command, sink: RunSink,
                                createParser: (sink: RunSink) => (value: JsonRecord) => void): Promise<void> {
  let failed = false;
  let tail = Buffer.alloc(0);
  function remember(text: string): void {
    const part = Buffer.from(text.slice(-FAILURE_TAIL_BYTES));
    tail = Buffer.from(Buffer.concat([tail, part]).subarray(-FAILURE_TAIL_BYTES));
  }
  function summarize(value: unknown, depth = 3): void {
    if (typeof value === "string") remember("\n" + value.slice(-FAILURE_TAIL_BYTES));
    else if (depth > 0 && Array.isArray(value)) {
      for (const item of value.slice(-8)) summarize(item, depth - 1);
    } else if (depth > 0 && value && typeof value === "object") {
      const entry = record(value);
      for (const key of ["error", "errors", "code", "type", "message", "reason", "detail"]) {
        summarize(entry[key], depth - 1);
      }
    }
  }
  const parse = createParser({
    session(id) { sink.session(id); },
    emit(event) { sink.emit(event); },
    fail(...details) {
      failed = true;
      for (const detail of details) summarize(detail);
    },
  });
  const lines = ndjson(event => {
    if (event.type === "error" || event.event === "error") summarize(event);
    parse(event);
  });
  const proc = execute({ ...command, onOutput(channel, chunk) {
    if (channel === "stdout") lines.write(chunk);
    else remember(chunk);
  } });
  const reply = await proc.done.catch((error: unknown) => {
    command.signal?.throwIfAborted();
    if (error instanceof GatewayError || (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw error;
    summarize(error instanceof Error ? error.message : undefined);
    throw classifyCliFailure(tail.toString("utf8"));
  });
  command.signal?.throwIfAborted();
  lines.finish();
  if (failed || reply.code !== 0) throw classifyCliFailure(tail.toString("utf8"));
}

export async function loginViaPty(opts: RunnerOptions, profile: Profile, ctx: LoginContext,
                                  shellCommand: string,
                                  getAuth: CliRunner["authStatus"], options: {
                                    pollForAuth?: boolean;
                                    prepareCommand?: (command: Command) => Command;
                                    manualCodeWithState?: boolean;
                                  } = {}): Promise<ProfileAuthStatus> {
  const local = new AbortController();
  const signal = AbortSignal.any([ctx.signal, local.signal]);
  const pending = { stdout: "", stderr: "" };
  let open: Promise<void> | undefined;
  let relay: Promise<void> | undefined;
  let openError: GatewayError | undefined;
  let ptyActive = true;

  ctx.emit({ type: "waiting", profileId: profile.id });
  const command = commandFor(opts, profile, "script", ["-qefc", shellCommand, "/dev/null"], signal);
  const proc = (opts.execute ?? spawnManaged)({
    ...(options.prepareCommand?.(command) ?? command),
    keepStdinOpen: true,
    onOutput(channel, chunk) {
      if (open || signal.aborted) return;
      pending[channel] = (pending[channel] + chunk).slice(-32768);
      const clean = stripVTControlCharacters(pending[channel]);
      if (ctx.mode !== "remote-browser") {
        for (const [match] of clean.matchAll(/https:\/\/[^\s<>"']+(?=[\s<>"'])/gi)) {
          const url = match.replace(/[)\],.]+$/, "");
          const authorization = loginAuthorization(url);
          if (!authorization) continue;
          open = Promise.resolve().then(() => {
            signal.throwIfAborted();
            const sendCode = async (code: string) => {
              const state = authorization.state;
              if (!options.manualCodeWithState || state === undefined) return writeCode(code);
              if (!AUTHORIZATION_CODE.test(state)) throw new Error("The provider's terminal state format is invalid.");
              await writeCode(code + "#" + state);
            };
            ctx.onAuthUrl(url, authorization.callback, createLoginCallback(authorization, ctx.signal, sendCode,
              () => ptyActive && !signal.aborted));
          }).catch(() => {
            openError = new GatewayError(502, "CLI_LOGIN_FAILED", "The authorization link could not be verified.");
            local.abort();
          });
          return;
        }
        return;
      }
      const match = /https:\/\/[^\s<>"']+(?=[\s<>"'])/i.exec(clean)?.[0]?.replace(/[)\],.]+$/, "");
      if (match) {
        open = Promise.resolve().then(() => ctx.openUrlViaCdp(match, signal)).then((tab) => {
          ctx.emit({ type: "browser_opened", profileId: profile.id });
          if (options.pollForAuth && tab && proc.writeInput) {
            relay = tab.waitForCode(signal).then(writeCode).catch(() => {
              // The CLI can also complete the login itself while the callback is being watched.
            });
          }
        }).catch(() => {
          if (!ctx.signal.aborted) {
            openError = new GatewayError(502, "CDP_OPEN_FAILED", "The authorization page could not be opened.");
          }
          local.abort();
        });
      }
    },
  });

  async function writeCode(code: string): Promise<void> {
    signal.throwIfAborted();
    if (!proc.writeInput) throw new Error("The login terminal does not accept input.");
    await proc.writeInput(code + "\n");
  }

  const checkAuth = async (): Promise<ProfileAuthStatus> => {
    for (;;) {
      await delay(opts.authPollMs ?? 1200, undefined, { signal });
      const result = await getAuth(profile, signal);
      if (result.status === "authenticated") return result;
    }
  };

  try {
    const exit = proc.done.finally(() => { ptyActive = false; }).then((value) => ({ value }));
    const result = options.pollForAuth ? await Promise.race([exit, checkAuth()]) : await exit;
    await open;
    ctx.signal.throwIfAborted();
    if (openError) throw openError;
    if ("status" in result) return result;
    if (result.value.code === 0) {
      const status = await getAuth(profile, signal);
      if (status.status === "authenticated") return status;
    }
    throw new GatewayError(502, "CLI_LOGIN_FAILED", "The agent CLI did not confirm login.");
  } catch (error) {
    ctx.signal.throwIfAborted();
    throw openError ?? error;
  } finally {
    local.abort();
    await proc.stop().catch(() => undefined);
    await open;
    await relay;
  }
}
