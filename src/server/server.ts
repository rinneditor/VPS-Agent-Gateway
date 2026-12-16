import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { BrowserManager, nativeBrowserDriver } from "../browser/manager.js";
import type { BrowserDriver } from "../browser/manager.js";
import { probeDesktopStatus } from "../desktop/probe.js";
import { assertLoopbackHost, AuthGuard, bodyTooLarge, DEFAULT_GUARD, GatewayError, hostCliDirs, hostUser,
  ProfileConcurrencyGuard, readJsonBody, redactSecrets, validateTimezone } from "../security/guard.js";
import { loginNotActive } from "../security/oauth.js";
import type { LoginCallbackHandler } from "../security/oauth.js";
import { parseApi, probeApi } from "../security/codex-api.js";
import { readCodexApi, ProfileStore, profileKey, validateProfileId } from "../security/profiles.js";
import { CLI_IDS, PROTOCOL_VERSION } from "../sdk/protocol.js";
import type { ActiveRunInfo, BrowserClipboardResponse, BrowserStopResponse, BrowserStreamEvent, DeleteProfileResponse, DesktopStatus,
  ErrorResponse, GuardPolicySummary, ListProfilesResponse, ListRunsResponse, LoginCallbackResponse, LoginStreamEvent,
  NodeInfoResponse, ProfileLoginRequest, ProfileLogoutResponse, RunCancelResponse, RunChatRequest, RunnerInfo,
  RunStreamEvent, WorkspacesResponse } from "../sdk/protocol.js";
import { invalidRequest, parseBrowserInput, parseBrowserRequest, parseBrowserStopProfile, parseBrowserStopRequest,
  parseBrowserTab, parseLoginCallbackRequest, parseLoginRequest, parseLogoutRequest, parseProfileRequest, parseRunRequest,
  validateRunId } from "./requests.js";
import { createRunners } from "../runners/index.js";
import type { RunnerRegistry } from "../runners/index.js";

declare const __VAG_BUILD__: string;
declare const __VAG_VERSION__: string;
export const GATEWAY_VERSION = typeof __VAG_VERSION__ === "string" ? __VAG_VERSION__ : "dev";
const buildId = typeof __VAG_BUILD__ === "string" ? __VAG_BUILD__ : "dev";
export const DEFAULT_PORT = 8000;
const PROXY_LOGIN_TIMEOUT_MS = 600000;

type PolicyOptions = Partial<Omit<GuardPolicySummary, "loopbackOnly" | "bridgePortMin" | "bridgePortMax">>;
export interface GatewayOptions {
  token: string;
  host?: string;
  port?: number;
  home?: string;
  timezone?: string;
  guard?: PolicyOptions;
  browserDriver?: BrowserDriver;
  probeDesktop?: (signal?: AbortSignal) => Promise<DesktopStatus>;
  runners?: RunnerRegistry;
  log?: (message: string) => void;
}

function json(res: ServerResponse, status: number, value: object): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
}

function readId(value: string): string {
  try { return decodeURIComponent(value); } catch { throw invalidRequest("Malformed URL path."); }
}

function eventLine(event: BrowserStreamEvent | LoginStreamEvent | RunStreamEvent): string {
  return "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n";
}

function sse(res: ServerResponse, disconnect: AbortController, noStore = false) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": noStore ? "no-store, no-transform" : "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  const ping = setInterval(() => {
    if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) res.write(": ping\n\n");
  }, 15000).unref();
  res.once("close", () => clearInterval(ping));
  return {
    emit(event: RunStreamEvent | LoginStreamEvent) {
      if (res.destroyed || res.writableEnded) return;
      if (res.writableLength > 1024 * 1024) {
        disconnect.abort("client_disconnected");
        res.destroy();
        return;
      }
      res.write(eventLine(event));
    },
    async write(event: BrowserStreamEvent, signal: AbortSignal): Promise<void> {
      signal.throwIfAborted();
      if (res.destroyed || res.writableEnded) throw new Error("The viewing stream is closed.");
      await new Promise<void>((resolve, reject) => {
        let flushed = false;
        const done = (error?: Error) => {
          res.off("drain", check);
          res.off("close", cancel);
          signal.removeEventListener("abort", cancel);
          if (error) reject(error);
          else resolve();
        };
        const check = () => { if (flushed && !res.writableNeedDrain) done(); };
        const cancel = () => done(new Error("The viewing stream closed before delivery."));
        res.on("drain", check);
        res.once("close", cancel);
        signal.addEventListener("abort", cancel, { once: true });
        res.write(eventLine(event), (error) => {
          if (error) { done(error); return; }
          flushed = true;
          check();
        });
      });
    },
    end() {
      clearInterval(ping);
      if (!res.destroyed) res.end();
    },
  };
}

function reason(signal: AbortSignal): string {
  return signal.reason instanceof DOMException && signal.reason.name === "TimeoutError" ? "timeout"
    : typeof signal.reason === "string" ? signal.reason : "cancelled";
}

function cliError(error: unknown, code: string, message: string): GatewayError {
  if (error instanceof GatewayError) return error;
  if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    return new GatewayError(503, "CLI_UNAVAILABLE", "A required agent CLI or PTY command is unavailable.");
  }
  return new GatewayError(502, code, message);
}

interface Job {
  abort: AbortController;
  settled: Promise<void>;
}

export async function startGateway(options: GatewayOptions) {
  const requestedHost = options.host ?? "127.0.0.1";
  assertLoopbackHost(requestedHost);
  // A hosts-file entry for localhost cannot change the interface we bind.
  const host = requestedHost === "localhost" ? "127.0.0.1" : requestedHost;
  const timezone = validateTimezone(options.timezone ?? process.env.VAG_TZ ??
    Intl.DateTimeFormat().resolvedOptions().timeZone);
  const policy = { ...DEFAULT_GUARD, ...options.guard };
  if (!Number.isSafeInteger(policy.minRunIntervalMs) || policy.minRunIntervalMs < 0 ||
      [policy.maxBodyBytes, policy.maxImageBytes, policy.maxAuthFailures, policy.authWindowSec,
        policy.maxConcurrentRuns, policy.maxGlobalRuns].some((value) => !Number.isSafeInteger(value) || value < 1) ||
      (policy.pathPolicy !== "sanitize" && policy.pathPolicy !== "reject")) {
    throw new Error("Invalid gateway guard configuration.");
  }
  const auth = new AuthGuard(options.token, policy.maxAuthFailures, policy.authWindowSec * 1000);
  const concurrency = new ProfileConcurrencyGuard(policy);
  const profiles = await ProfileStore.open(options.home);
  const env = { timezone, user: hostUser(), cliDirs: hostCliDirs() };
  const browser = new BrowserManager(options.browserDriver ?? nativeBrowserDriver(env));
  const probeDesktop = options.probeDesktop ?? probeDesktopStatus;
  const runners = options.runners ?? createRunners({ ...env, probeHome: profiles.home });
  const jobs = new Map<string, Set<Job>>();
  const mutations = new Map<string, Promise<unknown>>();
  const runs = new Map<string, { abort: AbortController; info: ActiveRunInfo }>();
  const loginCallbacks = new Map<string, LoginCallbackHandler>();
  let shutdown: Promise<void> | undefined;
  let detected: { until: number; value: Promise<RunnerInfo[]> } | undefined;
  const log = (message: string) => options.log?.(redactSecrets(message));

  function runnerInfo(): Promise<RunnerInfo[]> {
    if (!detected || detected.until <= Date.now()) {
      detected = { until: Date.now() + 30000, value: Promise.all(CLI_IDS.map((cli) => runners[cli].detect())) };
    }
    return detected.value;
  }

  function withProfile<T>(id: string, signal: AbortSignal, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const key = profileKey(id);
    if (shutdown) throw new GatewayError(503, "SHUTTING_DOWN", "The gateway is stopping.");
    if (mutations.has(key)) throw new GatewayError(409, "PROFILE_BUSY", "The profile is changing.");
    const active = jobs.get(key) ?? new Set<Job>();
    jobs.set(key, active);
    const abort = new AbortController();
    const combined = AbortSignal.any([abort.signal, signal]);
    const result = Promise.resolve().then(() => {
      combined.throwIfAborted();
      return task(combined);
    }).finally(() => {
      active.delete(job);
      if (!active.size) jobs.delete(key);
    });
    const job = { abort, settled: result.then(() => undefined, () => undefined) };
    active.add(job);
    return result;
  }

  function mutate<T>(id: string, task: (key: string) => Promise<T>): Promise<T> {
    const key = profileKey(id);
    if (shutdown) throw new GatewayError(503, "SHUTTING_DOWN", "The gateway is stopping.");
    if (mutations.has(key)) throw new GatewayError(409, "PROFILE_BUSY", "The profile is changing.");
    const result = Promise.resolve().then(() => task(key)).finally(() => { mutations.delete(key); });
    mutations.set(key, result);
    return result;
  }

  function requireIdle(key: string): void {
    if (jobs.get(key)?.size) throw new GatewayError(409, "PROFILE_BUSY", "The profile is in use.");
  }

  async function login(id: string, input: ProfileLoginRequest, res: ServerResponse,
                       disconnect: AbortController, session?: string): Promise<void> {
    await withProfile(id, disconnect.signal, async (jobSignal) => {
      const profile = await profiles.get(id);
      if (profile.cli === "codex" && await readCodexApi(profile))
        throw new GatewayError(409, "API_CONFIGURED", "Log out of the API profile first.");
      const mode = input.mode ?? "remote-browser";
      const proxy = mode === "client-proxy";
      const signal = AbortSignal.any([jobSignal, proxy ? AbortSignal.timeout(PROXY_LOGIN_TIMEOUT_MS)
        : browser.signalFor(profile.id, session)]);
      signal.throwIfAborted();
      const key = profileKey(profile.id);
      const release = concurrency.enter(key, "login");
      const stream = sse(res, disconnect, proxy);
      let terminal: LoginStreamEvent;
      try {
        try {
          const auth = await runners[profile.cli].startLogin(profile, proxy ? {
            signal, emit: stream.emit, mode,
            onAuthUrl(url, callback, submit) {
              if (signal.aborted || loginCallbacks.has(key)) return;
              loginCallbacks.set(key, submit);
              stream.emit({ type: "auth_url", profileId: id, url, callback });
            },
          } : {
            signal, emit: stream.emit, mode,
            openUrlViaCdp: (url, signal) => browser.openUrlViaCdp(url, signal),
          });
          signal.throwIfAborted();
          terminal = { type: "succeeded", profileId: id, auth };
        } catch (error) {
          const failure = cliError(error, "CLI_LOGIN_FAILED", "The agent CLI did not confirm login.");
          terminal = signal.aborted ? { type: "aborted", profileId: id, reason: reason(signal) }
            : { type: "failed", profileId: id, code: failure.code, message: failure.message };
        }
        if (proxy) loginCallbacks.delete(key);
        else {
          const clearCache = terminal.type === "succeeded" && terminal.auth.status === "authenticated" &&
            input.clearBrowserCacheOnComplete !== false;
          let stopped = false;
          try {
            browser.assertSession(session);
            if (clearCache) {
              await mutate(profile.id, async () => {
                browser.assertSession(session);
                jobSignal.throwIfAborted();
                await browser.stop(profile.id);
                stopped = true;
                jobSignal.throwIfAborted();
                await profiles.clearBrowserCache(profile.id);
              });
            } else await browser.stop(profile.id);
          } catch {
            terminal = jobSignal.aborted ? { type: "aborted", profileId: id, reason: reason(jobSignal) }
              : { type: "failed", profileId: id, code: stopped ? "BROWSER_CACHE_CLEAR_FAILED" : "BROWSER_STOP_FAILED",
                message: stopped ? "Login completed, but the authorization browser cache could not be cleared."
                  : "The authorization browser could not be stopped cleanly." };
          }
        }
        stream.emit(terminal);
      } finally {
        release();
        stream.end();
      }
    });
  }

  async function run(req: RunChatRequest, res: ServerResponse, disconnect: AbortController): Promise<void> {
    const runId = req.runId ?? randomUUID();
    await withProfile(req.profileId, disconnect.signal, async (jobSignal) => {
      const profile = await profiles.get(req.profileId);
      if (req.images?.length && profile.cli === "antigravity") {
        throw new GatewayError(400, "IMAGES_UNSUPPORTED", "This runner does not accept image attachments.");
      }
      const cwd = req.workspaceMode === "vps-workspace" && req.vpsWorkspace
        ? await profiles.resolveVpsWorkspace(req.vpsWorkspace) : profile.emptyCwd;
      jobSignal.throwIfAborted();
      if (runs.has(runId)) throw new GatewayError(409, "RUN_ID_CONFLICT", "The run ID is already active.");
      const release = concurrency.enter(profileKey(req.profileId), "run");
      const cancel = new AbortController();
      const signal = AbortSignal.any([jobSignal, cancel.signal, AbortSignal.timeout((req.timeoutSec ?? 300) * 1000)]);
      runs.set(runId, { abort: cancel, info: { runId, profileId: profile.id, cli: profile.cli, startedAt: Date.now(),
        workspaceMode: req.workspaceMode ?? "local-bridge" } });
      const stream = sse(res, disconnect);
      let sessionId = req.sessionId ?? undefined;
      let started = false;
      let failed = false;
      function emitStarted(): void {
        if (started) return;
        started = true;
        stream.emit({ type: "started", runId, sessionId, cli: profile.cli });
      }
      try {
        await runners[profile.cli].run(profile, req, { cwd, signal, sink: {
          session(id) {
            if (typeof id === "string" && id.length > 0 && id.length <= 256) {
              sessionId = id;
              emitStarted();
            }
          },
          emit(event) {
            emitStarted();
            stream.emit(event);
          },
          fail() { failed = true; },
        } });
        signal.throwIfAborted();
        if (failed) throw new GatewayError(502, "CLI_RUN_FAILED", "The agent CLI reported a failed turn.");
        emitStarted();
        stream.emit({ type: "completed", runId, sessionId, exitCode: 0 });
      } catch (error) {
        emitStarted();
        if (signal.aborted) stream.emit({ type: "aborted", runId, reason: reason(signal) });
        else {
          const failure = cliError(error, "CLI_RUN_FAILED", "The agent CLI could not finish the run.");
          stream.emit({ type: "error", code: failure.code, message: failure.message });
        }
      } finally {
        runs.delete(runId);
        release();
        stream.end();
      }
    });
  }

  async function listProfiles(): Promise<ListProfilesResponse> {
    const records = await profiles.listWithBrowserCache();
    return { profiles: records.map(record => {
      const key = profileKey(record.id);
      const activeRunIds = Array.from(runs.values(), run => run.info)
        .filter(run => profileKey(run.profileId) === key).map(run => run.runId);
      return { ...record, busy: jobs.has(key) || mutations.has(key), activeRunIds };
    }) };
  }

  async function dispatch(req: IncomingMessage, res: ServerResponse, expectation?: "continue" | "invalid"): Promise<void> {
    const disconnect = new AbortController();
    req.on("error", () => disconnect.abort("client_disconnected"));
    req.once("close", () => { if (!req.complete) disconnect.abort("client_disconnected"); });
    res.once("close", () => { if (!res.writableFinished) disconnect.abort("client_disconnected"); });
    try {
      await startup;
      if (res.destroyed || disconnect.signal.aborted) return;
      auth.check(req.headers.authorization, req.socket.remoteAddress ?? "loopback");
      if (Number(req.headers["content-length"]) > policy.maxBodyBytes) throw bodyTooLarge();
      if (expectation === "invalid") {
        throw new GatewayError(417, "EXPECTATION_FAILED", "Unsupported HTTP expectation.");
      }
      if (expectation === "continue") res.writeContinue();
      const method = req.method;
      const route = req.url?.split("?", 1)[0];
      const body = await readJsonBody(req, policy.maxBodyBytes);
      const session = req.headers["x-vag-browser-session"];
      if (session !== undefined && (typeof session !== "string" || !/^[A-Za-z0-9_-]{32,64}$/.test(session))) {
        throw invalidRequest("Invalid browser session.");
      }
      if (route?.startsWith("/v1/browser/") && route !== "/v1/browser/start") browser.assertSession(session);
      if (method === "GET" && route === "/v1/info") {
        const [ids, info, desktop] = await Promise.all([profiles.list(), runnerInfo(), probeDesktop(disconnect.signal)]);
        json(res, 200, { protocolVersion: PROTOCOL_VERSION, gatewayVersion: GATEWAY_VERSION, timezone, buildId,
          capabilities: ["idle-delete", "browser-session", "strict-auth", "codex-api"],
          runners: info, profiles: ids, browser: browser.status(), desktop, guard: policy } satisfies NodeInfoResponse);
        return;
      }
      if (method === "POST" && route === "/v1/codex-api/create") {
        const api = parseApi(body);
        const id = (body as { profile?: unknown }).profile;
        if (typeof id !== "string") throw invalidRequest("Missing profile.");
        validateProfileId(id);
        await mutate(id, async key => { requireIdle(key); await profiles.create(id, "codex", api); });
        json(res, 201, { models: [] });
        return;
      }
      if (method === "POST" && (route === "/v1/codex-api/models" || route === "/v1/codex-api/test")) {
        const test = route.endsWith("/test");
        json(res, 200, await probeApi(parseApi(body, test), test, disconnect.signal));
        return;
      }
      if (method === "GET" && route === "/v1/workspaces") {
        json(res, 200, { workspaces: await profiles.listWorkspaces() } satisfies WorkspacesResponse);
        return;
      }
      if (method === "GET" && route === "/v1/profiles") {
        json(res, 200, await listProfiles());
        return;
      }
      const match = route?.match(/^\/v1\/profiles\/([^/]+)(?:\/(auth|logout|delete-if-idle|login(?:\/callback)?))?$/);
      if (match?.[1]) {
        const id = validateProfileId(readId(match[1]));
        if (method === "POST" && !match[2]) {
          const { cli } = parseProfileRequest(body);
          const profile = await mutate(id, async (key) => {
            requireIdle(key);
            return profiles.create(id, cli);
          });
          json(res, 201, profile);
          return;
        }
        if (method === "GET" && match[2] === "auth") {
          const status = await withProfile(id, disconnect.signal, async (signal) => {
            const profile = await profiles.get(id);
            return runners[profile.cli].authStatus(profile, signal);
          });
          json(res, 200, status);
          return;
        }
        if (method === "POST" && match[2] === "login") {
          await login(id, parseLoginRequest(body), res, disconnect, session);
          return;
        }
        if (method === "POST" && match[2] === "delete-if-idle") {
          const expected = (body as { instanceId?: unknown } | undefined)?.instanceId;
          if (typeof expected !== "string" || !expected) throw invalidRequest("Expected profile instanceId.");
          await mutate(id, async key => {
            requireIdle(key);
            const profile = await profiles.get(id);
            const box = browser.status();
            if (profile.instanceId !== expected || (box.status !== "stopped" && profileKey(box.profileId) === key)) {
              throw new GatewayError(409, "PROFILE_CHANGED", "Profile changed or its browser is in use.");
            }
            await profiles.remove(id);
            concurrency.forget(key);
          });
          json(res, 200, { status: "deleted", profileId: id } satisfies DeleteProfileResponse);
          return;
        }
        if (method === "POST" && match[2] === "logout") {
          const clearedBrowserCache = parseLogoutRequest(body).clearBrowserCache !== false;
          await mutate(id, async (key) => {
            requireIdle(key);
            const box = browser.status();
            if (box.status !== "stopped" && box.profileId === id) browser.assertSession(session);
            await browser.stop(id);
            await profiles.logout(id, clearedBrowserCache);
          });
          json(res, 200, { status: "logged_out", profileId: id, clearedBrowserCache } satisfies ProfileLogoutResponse);
          return;
        }
        if (method === "POST" && match[2] === "login/callback") {
          const submit = loginCallbacks.get(profileKey(id));
          if (!submit) throw loginNotActive();
          await submit(parseLoginCallbackRequest(body));
          json(res, 200, { ok: true } satisfies LoginCallbackResponse);
          return;
        }
        if (method === "DELETE" && !match[2]) {
          await mutate(id, async (key) => {
            for (const job of jobs.get(key) ?? []) job.abort.abort("profile_deleted");
            await Promise.all([browser.stop(id), ...Array.from(jobs.get(key) ?? [], (job) => job.settled)]);
            await profiles.remove(id);
            concurrency.forget(key);
          });
          json(res, 200, { status: "deleted", profileId: id } satisfies DeleteProfileResponse);
          return;
        }
      }
      if (method === "POST" && route === "/v1/browser/start") {
        const input = parseBrowserRequest(body);
        const result = await withProfile(input.profileId, disconnect.signal, async (signal) => {
          const profile = await profiles.get(input.profileId);
          signal.throwIfAborted();
          if (mutations.has(profileKey(profile.id))) throw new GatewayError(409, "PROFILE_BUSY", "The profile is changing.");
          return browser.start(profile, input.idleTimeoutSec, session);
        });
        json(res, 200, result);
        return;
      }
      if (method === "POST" && route === "/v1/browser/stop") {
        const { profileId, clearCache } = parseBrowserStopRequest(body);
        if (clearCache && profileId) {
          await mutate(profileId, async (key) => {
            requireIdle(key);
            browser.assertSession(session);
            await browser.stop(profileId);
            await profiles.clearBrowserCache(profileId);
          });
        } else await browser.stop(profileId);
        json(res, 200, { status: "stopped" } satisfies BrowserStopResponse);
        return;
      }
      if (method === "GET" && route === "/v1/browser/stream") {
        let stream: ReturnType<typeof sse> | undefined;
        try {
          await browser.watch(() => {
            stream = sse(res, disconnect, true);
            return stream.write;
          }, disconnect.signal);
        } finally {
          stream?.end();
        }
        return;
      }
      if (method === "POST" && route === "/v1/browser/input") {
        await browser.input(parseBrowserInput(body));
        json(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && route === "/v1/browser/clipboard") {
        const profileId = parseBrowserStopProfile(body);
        if (!profileId) throw invalidRequest("The authorization browser profileId is required.");
        json(res, 200, { text: await browser.readClipboard(profileId) } satisfies BrowserClipboardResponse);
        return;
      }
      if (method === "POST" && route === "/v1/browser/tab") {
        await browser.selectTab(parseBrowserTab(body));
        json(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && route === "/v1/runs") {
        await run(parseRunRequest(body, policy), res, disconnect);
        return;
      }
      if (method === "GET" && route === "/v1/runs") {
        json(res, 200, { runs: Array.from(runs.values(), run => run.info) } satisfies ListRunsResponse);
        return;
      }
      const cancel = route?.match(/^\/v1\/runs\/([^/]+)\/cancel$/)?.[1];
      if (method === "POST" && cancel) {
        const id = validateRunId(readId(cancel));
        const run = runs.get(id);
        if (!run) throw new GatewayError(404, "RUN_NOT_FOUND", "No active run uses this ID.");
        run.abort.abort("cancelled");
        json(res, 200, { status: "cancelling", runId: id } satisfies RunCancelResponse);
        return;
      }
      throw new GatewayError(404, "NOT_FOUND", "No such gateway endpoint.");
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) { res.end(); return; }
      if (disconnect.signal.aborted) return;
      const failure = error instanceof GatewayError ? error
        : new GatewayError(500, "INTERNAL_ERROR", "The gateway could not complete the request.");
      if (!(error instanceof GatewayError)) log("A gateway request failed.");
      if (failure.status === 413 || !req.complete) res.setHeader("Connection", "close");
      if (failure.status === 401) res.setHeader("WWW-Authenticate", "Bearer");
      if (failure.retryAfter !== undefined) res.setHeader("Retry-After", failure.retryAfter);
      json(res, failure.status, { error: { code: failure.code, message: failure.message } } satisfies ErrorResponse);
    }
  }

  // Wait for the listener reservation before sweeping so a duplicate start on the same port
  // cannot remove files from the live service. Hold requests until this startup work finishes.
  let ready!: () => void;
  let startFailed!: (error: unknown) => void;
  const startup = new Promise<void>((resolve, reject) => { ready = resolve; startFailed = reject; });
  void startup.catch(() => undefined);
  const server = createServer({ requestTimeout: 30000, headersTimeout: 15000 },
    (req, res) => { void dispatch(req, res); });
  server.on("checkContinue", (req, res) => { void dispatch(req, res, "continue"); });
  server.on("checkExpectation", (req, res) => { void dispatch(req, res, "invalid"); });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port: options.port ?? DEFAULT_PORT }, () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.on("error", () => log("The gateway listener reported an error."));
  try {
    await profiles.sweepStaleTemp();
    ready();
  } catch (error) {
    startFailed(error);
    server.close();
    server.closeAllConnections();
    throw error;
  }
  const address = server.address() as AddressInfo;
  function close(): Promise<void> {
    return shutdown ??= Promise.resolve().then(async () => {
      const done = new Promise<void>((resolve, reject) => {
        server.close((error) => { if (error) reject(error); else resolve(); });
      });
      const pending = Array.from(jobs.values()).flatMap((entries) => Array.from(entries));
      for (const job of pending) job.abort.abort("shutdown");
      await Promise.all([done, browser.stop(), ...pending.map((job) => job.settled),
        ...Array.from(mutations.values(), mutation => mutation.catch(() => undefined))]);
    });
  }
  return { server, address, close, profiles, browser };
}
