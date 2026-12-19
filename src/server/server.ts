import { NativeLeases } from "./native-leases.js";
import { accountBinding, accountPermitted, checkAccount, directCallback, requireAccount,
  standardScopes, type AccountHost } from "./account-roles.js";
import type { NativeHost } from "../runners/native.js";
import { control } from "../security/control.js";
import { fail, type Grant, type Grants } from "../security/grants.js";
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
import { probeApi } from "../security/codex-api.js";
import { probeClaudeApi } from "../security/claude-api.js";
import { apiPermitted, apiRequest, checkApiBinding, checkApiTarget, checkServiceApiTarget, ownedApi, type ApiHost, type ApiHosts } from "./api-roles.js";
import { readCliApi, ProfileStore, profileKey, validateProfileId } from "../security/profiles.js";
import { API_CLI_IDS, CLI_IDS, PROTOCOL_VERSION, type ApiCli } from "../sdk/protocol.js";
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
  pairing?: boolean;
  apiHost?: ApiHost;
  apiHosts?: ApiHosts;
  apiBases?: Partial<Record<ApiCli, ReadonlySet<string>>>;
  nativeHost?: NativeHost;
  nativeClock?: () => number;
  visibleProfiles?: readonly string[];
  visibleWorkspaces?: readonly string[];
  accountHost?: AccountHost;
  // Embedded hosts alone can supply a separately isolated runtime and an explicit resource policy.
  clients?: { grants: Grants; profiles: readonly string[]; workspaces: readonly string[]; isolated?: boolean };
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
  const remoteRoles = process.env.VAG_REMOTE_ROLES !== "off";
  const apiHosts: ApiHosts = { ...options.apiHosts, ...(options.apiHost ? { codex: options.apiHost } : {}) };
  const hostForApi = (cli: ApiCli) => remoteRoles ? apiHosts[cli] : undefined;
  const hasTargetPolicy = API_CLI_IDS.some(cli => !!(options.apiBases?.[cli] ?? apiHosts[cli]?.bases));
  const noCustomTargets = new Set<string>();
  const serviceBases = (cli: ApiCli) => options.apiBases?.[cli] ?? apiHosts[cli]?.bases ??
    (hasTargetPolicy ? noCustomTargets : undefined);
  const apiHost = hostForApi("codex");
  const accountHost = remoteRoles ? options.accountHost : undefined;
  const env = { timezone, user: hostUser(), cliDirs: hostCliDirs() };
  const browser = new BrowserManager(options.browserDriver ?? nativeBrowserDriver(env));
  const probeDesktop = options.probeDesktop ?? probeDesktopStatus;
  const runners = options.runners ?? createRunners({ ...env, probeHome: profiles.home });
  const jobs = new Map<string, Set<Job>>();
  const mutations = new Map<string, Promise<unknown>>();
  let management: Awaited<ReturnType<typeof control>> | undefined;
  let grants = options.clients?.grants;
  const allowedProfile = (id: string) => (options.clients?.profiles ?? options.visibleProfiles ?? []).includes(id);
  const allowedWorkspace = (id: string) => (options.clients?.workspaces ?? options.visibleWorkspaces ?? []).includes(id);
  let native: NativeLeases | undefined;
  function browserBusy(key: string) {
    const box = browser.status();
    return box.status !== "stopped" && profileKey(box.profileId) === key;
  }
  const loginOwners = new Map<string, string>();
  const runs = new Map<string, { owner?: string; abort: AbortController; info: ActiveRunInfo }>();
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
    if (native?.occupied(key) || mutations.has(key)) throw new GatewayError(409, "PROFILE_BUSY", "The profile is changing.");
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
    if (native?.occupied(key) || mutations.has(key)) throw new GatewayError(409, "PROFILE_BUSY", "The profile is changing.");
    const result = Promise.resolve().then(() => task(key)).finally(() => { mutations.delete(key); });
    mutations.set(key, result);
    return result;
  }

  function requireIdle(key: string): void {
    if (jobs.get(key)?.size) throw new GatewayError(409, "PROFILE_BUSY", "The profile is in use.");
  }

  async function browserProfile(id: string) {
    const profile = await profiles.get(id);
    if ((profile.cli === "codex" || profile.cli === "claude-code") && await readCliApi(profile, profile.cli))
      throw new GatewayError(409, "API_CONFIGURED", "API profiles do not use browser login.");
    return profile;
  }

  async function login(id: string, input: ProfileLoginRequest, res: ServerResponse,
                       disconnect: AbortController, session?: string): Promise<void> {
    await withProfile(id, disconnect.signal, async (jobSignal) => {
      const profile = await browserProfile(id);
      const mode = input.mode ?? "remote-browser";
      const direct = mode === "client-browser";
      const proxy = mode !== "remote-browser";
      if (direct) {
        if (!accountHost || !loginOwners.has(profileKey(id))) fail("PAIR_FORBIDDEN");
        await checkAccount(profile, input.accountBinding);
        if (browserBusy(profileKey(id))) throw new GatewayError(409, "PROFILE_BUSY", "The profile is in use.");
      }
      const signal = AbortSignal.any([jobSignal, proxy ? AbortSignal.timeout(PROXY_LOGIN_TIMEOUT_MS)
        : browser.signalFor(profile.id, session)]);
      signal.throwIfAborted();
      const key = profileKey(profile.id);
      const release = concurrency.enter(key, "login");
      const stream = sse(res, disconnect, proxy);
      let terminal: LoginStreamEvent;
      try {
        try {
          const runner = direct ? accountHost! : runners[profile.cli];
          const auth = await runner.startLogin(profile, mode !== "remote-browser" ? {
            signal, emit: stream.emit, mode,
            onAuthUrl(url, callback, submit) {
              if (signal.aborted || loginCallbacks.has(key)) return;
              const loginId = direct ? randomUUID() : undefined;
              const validate = direct ? directCallback(url, callback) : undefined;
              let used = false;
              loginCallbacks.set(key, async input => {
                if (signal.aborted || input.loginId !== loginId) throw loginNotActive();
                if (direct && used) throw new GatewayError(409, "LOGIN_CALLBACK_USED", "Callback already submitted.");
                validate?.(input);
                used = true;
                await submit(input);
              });
              stream.emit({ type: "auth_url", profileId: id, url, callback, loginId });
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

  async function run(req: RunChatRequest, res: ServerResponse, disconnect: AbortController, grant?: Grant): Promise<void> {
    const runId = req.runId ?? randomUUID();
    await withProfile(req.profileId, disconnect.signal, async (jobSignal) => {
      const profile = await profiles.get(req.profileId);
      const apiCandidate = profile.cli === "codex" || profile.cli === "claude-code"
        ? await readCliApi(profile, profile.cli) : undefined;
      const roleHost = apiCandidate ? hostForApi(profile.cli as ApiCli) : undefined;
      if (!grant && apiCandidate) {
        const cli = profile.cli as ApiCli;
        checkServiceApiTarget(cli, apiCandidate.baseUrl, serviceBases(cli));
      }
      const pairedApi = grant && !!apiCandidate && !!roleHost && apiPermitted(roleHost, grant);
      const account = grant && !pairedApi && accountHost && accountPermitted(accountHost, grant, "runs:use");
      const api = pairedApi || req.apiBinding ? await ownedApi(profile, grant, roleHost) : undefined;
      if (req.accountBinding && !account) fail("PAIR_FORBIDDEN");
      if (api) checkApiBinding(profile, api, req.apiBinding);
      if (pairedApi) {
        if (!roleHost || !api || req.workspaceMode !== "vps-workspace" || !req.vpsWorkspace ||
            !allowedWorkspace(req.vpsWorkspace) || req.mcpBridge ||
            (req.permissionMode !== "plan" && req.permissionMode !== "auto")) fail("PAIR_FORBIDDEN");
        checkApiTarget(api, roleHost);
      }
      if (grant && !pairedApi) {
        if (!allowedProfile(profile.id) || (req.vpsWorkspace && !allowedWorkspace(req.vpsWorkspace))) fail("PAIR_FORBIDDEN");
        if (account) {
          if (profile.cli !== "codex" || req.workspaceMode !== "vps-workspace" || !req.vpsWorkspace ||
              req.mcpBridge || (req.permissionMode !== "plan" && req.permissionMode !== "auto")) fail("PAIR_FORBIDDEN");
          if (browserBusy(profileKey(profile.id))) throw new GatewayError(409, "PROFILE_BUSY", "The profile is in use.");
          await requireAccount(accountHost!, profile, req.accountBinding, jobSignal);
        } else if (!options.clients?.isolated || !options.runners || req.sessionId) fail("PAIR_FORBIDDEN");
      }
      if (req.images?.length && profile.cli === "antigravity") {
        throw new GatewayError(400, "IMAGES_UNSUPPORTED", "This runner does not accept image attachments.");
      }
      const cwd = req.workspaceMode === "vps-workspace" && req.vpsWorkspace
        ? await profiles.resolveVpsWorkspace(req.vpsWorkspace) : profile.emptyCwd;
      jobSignal.throwIfAborted();
      if (runs.has(runId)) throw new GatewayError(409, "RUN_ID_CONFLICT", "The run ID is already active.");
      const unlock = req.workspaceMode === "vps-workspace" ? await native?.lockWorkspace(cwd, req.vpsWorkspace!) : undefined;
      let release: () => void;
      try {
        jobSignal.throwIfAborted();
        if (runs.has(runId)) throw new GatewayError(409, "RUN_ID_CONFLICT", "The run ID is already active.");
        release = concurrency.enter(profileKey(req.profileId), "run");
      } catch (error) { unlock?.(); throw error; }
      const cancel = new AbortController();
      const signal = AbortSignal.any([jobSignal, cancel.signal, AbortSignal.timeout((req.timeoutSec ?? 300) * 1000)]);
      runs.set(runId, { owner: grant?.grantId, abort: cancel, info: { runId, profileId: profile.id, cli: profile.cli, startedAt: Date.now(),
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
        const runner = pairedApi ? roleHost! : account ? accountHost! : runners[profile.cli];
        await runner.run(profile, req, { cwd, signal, grantId: grant?.grantId, sink: {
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
        unlock?.();
        release();
        stream.end();
      }
    });
  }

  async function listProfiles(grant?: Grant): Promise<ListProfilesResponse> {
    const records = await profiles.listWithBrowserCache();
    return { profiles: await Promise.all(records.filter(record => !grant || (record.api
      ? apiPermitted(hostForApi(record.api.cli), grant) && record.ownerGrant === grant.grantId : allowedProfile(record.id)))
      .map(async ({ ownerGrant, ...record }) => {
      const key = profileKey(record.id);
      const activeRunIds = [...runs.values()].filter(run => !grant || run.owner === grant.grantId).map(run => run.info)
        .filter(run => profileKey(run.profileId) === key).map(run => run.runId);
      const busy = jobs.has(key) || mutations.has(key) || !!native?.occupied(key) || browserBusy(key);
      const authType = record.api ? "api" as const : "account" as const;
      if (!grant) return { ...record, authType, busy, activeRunIds };
      const account = !ownerGrant && record.cli === "codex" && (accountPermitted(accountHost, grant, "runs:use") ||
        accountPermitted(accountHost, grant, "profiles:manage")) ? await accountBinding(await profiles.get(record.id)) : undefined;
      return { id: record.id, cli: record.cli, createdAt: record.createdAt, instanceId: record.instanceId,
        ...(ownerGrant ? { api: record.api, apiModel: record.apiModel } : {}), accountBinding: account,
        authType, busy, hasBrowserCache: false, activeRunIds };
    })) };
  }

  async function dispatch(req: IncomingMessage, res: ServerResponse, expectation?: "continue" | "invalid"): Promise<void> {
    const disconnect = new AbortController();
    req.on("error", () => disconnect.abort("client_disconnected"));
    req.once("close", () => { if (!req.complete) disconnect.abort("client_disconnected"); });
    res.once("close", () => { if (!res.writableFinished) disconnect.abort("client_disconnected"); });
    try {
      await startup;
      if (res.destroyed || disconnect.signal.aborted) return;
      const grant = auth.check(req.headers.authorization, req.socket.remoteAddress ?? "loopback",
        digest => grants?.authenticate(digest));
      if (grant && grants && grant.state === "active" && req.url?.split("?")[0] !== "/v1/clients/self") {
        const detach = grants.watch(grant, disconnect);
        res.once("close", detach);
        disconnect.signal.addEventListener("abort", () => {
          if (["revoked", "expired"].includes(disconnect.signal.reason)) res.destroy();
        }, { once: true });
      }
      if (Number(req.headers["content-length"]) > policy.maxBodyBytes) throw bodyTooLarge();
      if (expectation === "invalid") {
        throw new GatewayError(417, "EXPECTATION_FAILED", "Unsupported HTTP expectation.");
      }
      if (expectation === "continue") res.writeContinue();
      const method = req.method;
      const route = req.url?.split("?", 1)[0];
      const body = await readJsonBody(req, route?.startsWith("/v1/clients/") ? Math.min(policy.maxBodyBytes, 8192) : policy.maxBodyBytes);
      if (grant && !grants?.usable(grant)) fail("PAIR_EXPIRED");
      if (route === "/v1/clients/self/activate" || route === "/v1/clients/self") {
        if (!grant || !grants) fail("PAIR_FORBIDDEN");
        if (method === "POST" && route === "/v1/clients/self/activate") {
          json(res, 200, grants.activate(grant, body));
          return;
        }
        if (method === "DELETE" && route === "/v1/clients/self") {
          if (body !== undefined) fail("PAIR_INVALID");
          json(res, 200, grants.revoke(grant.grantId));
          return;
        }
        fail("PAIR_FORBIDDEN");
      }
      if (route?.startsWith("/v1/native/")) {
        if (!grant || !native || !native.permitted(grant)) fail("PAIR_FORBIDDEN");
        if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) fail("PAIR_FORBIDDEN");
        const result = await native.handle(grant, req, res, body);
        if (result) json(res, 200, result);
        return;
      }
      let session = req.headers["x-vag-browser-session"];
      if (session !== undefined && (typeof session !== "string" || !/^[A-Za-z0-9_-]{32,64}$/.test(session))) {
        throw invalidRequest("Invalid browser session.");
      }
      const apiMatch = route?.match(/^\/v1\/api-roles\/(codex|claude-code)\/(models|test|create|update)$/);
      const namedApiMatch = route?.match(/^\/v1\/(codex|claude)-api\/(models|test|create|update)$/);
      const apiRoute = apiMatch?.[2] ?? namedApiMatch?.[2];
      const apiCli = (apiMatch?.[1] ?? (namedApiMatch?.[1] === "claude" ? "claude-code" : "codex")) as ApiCli;
      const routeApiHost = hostForApi(apiCli);
      const pairedApi = grant && API_CLI_IDS.some(cli => apiPermitted(hostForApi(cli), grant));
      const accountRun = grant && accountPermitted(accountHost, grant, "runs:use");
      const accountLogin = grant && accountPermitted(accountHost, grant, "profiles:manage");
      if (grant) {
        if (grant.state !== "active" || disconnect.signal.aborted) fail("PAIR_FORBIDDEN");
        const canRead = grant.scopes.includes("node:read");
        const isolated = options.clients?.isolated && options.runners;
        const canRun = pairedApi || accountRun || isolated && grant.scopes.includes("runs:use");
        const manage = isolated && options.browserDriver && grant.scopes.includes("profiles:manage");
        const action = method + " " + route;
        const profileRoute = route?.match(/^\/v1\/profiles\/([^/]+)\/(auth|login|login\/callback|logout|delete-if-idle)$/);
        if (canRead && ["GET /v1/info", "GET /v1/profiles", "GET /v1/api-roles", "GET /v1/workspaces"].includes(action)) {
          // Summaries are filtered below before serialization.
        } else if (canRun && (action === "GET /v1/runs" || action === "POST /v1/runs" ||
          /^POST \/v1\/runs\/[^/]+\/cancel$/.test(action))) {
          // Only the caller's own runs are visible.
        } else if ((accountRun || accountLogin) && profileRoute?.[2] === "auth" && method === "GET" &&
            allowedProfile(readId(profileRoute[1]!))) {
          // The credential source is checked inside the profile lock.
        } else if (accountLogin && method === "POST" && route?.match(/^\/v1\/profiles\/([^/]+)(?:\/login(?:\/callback)?)?$/)) {
          const id = validateProfileId(readId(route.split("/")[3]!));
          if (!allowedProfile(id) || req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined)
            fail("PAIR_FORBIDDEN");
          if (profileRoute?.[2] === "login" && (body as ProfileLoginRequest)?.mode !== "client-browser") fail("PAIR_FORBIDDEN");
          if (profileRoute?.[2] === "login/callback" && loginOwners.get(profileKey(id)) !== grant.grantId) fail("PAIR_FORBIDDEN");
        } else if (pairedApi && ((method === "POST" && apiRoute && routeApiHost) ||
            (profileRoute?.[2] === "auth" && method === "GET") ||
            (profileRoute?.[2] === "delete-if-idle" && method === "POST"))) {
          if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) fail("PAIR_FORBIDDEN");
          // The grant and instance are checked under the profile lock below.
        } else if (manage && profileRoute && (profileRoute[2] === "auth" ? method === "GET" : method === "POST")) {
          const id = readId(profileRoute[1]!);
          if (!allowedProfile(id)) fail("PAIR_FORBIDDEN");
          if (profileRoute[2] === "login/callback" && loginOwners.get(profileKey(id)) !== grant.grantId) fail("PAIR_FORBIDDEN");
        } else if (manage && (action === "GET /v1/browser/stream" ||
          /^POST \/v1\/browser\/(start|stop|input|clipboard|tab)$/.test(action))) {
          const id = (body as { profileId?: string })?.profileId;
          if (id !== undefined && !allowedProfile(id)) fail("PAIR_FORBIDDEN");
        } else fail("PAIR_FORBIDDEN");
        // Namespace client browser sessions independently of caller-supplied headers.
        session = grant.grantId + ":" + (session ?? "");
      }
      if (route?.startsWith("/v1/browser/") && route !== "/v1/browser/start") browser.assertSession(session);
      if (method === "GET" && route === "/v1/info") {
        if (grant) {
          const { grantId, scopes, expiresAt } = grant;
          json(res, 200, { protocolVersion: PROTOCOL_VERSION, gatewayVersion: GATEWAY_VERSION, timezone, buildId,
            nodeId: grant.nodeId, capabilities: ["client-pairing-v1",
              ...(apiPermitted(hostForApi("codex"), grant) ? ["codex-api-roles-v1"] : []),
              ...(apiPermitted(hostForApi("claude-code"), grant) ? ["claude-api-roles-v1"] : []),
              ...(accountRun ? ["codex-account-roles-v1"] : []), ...(accountLogin ? ["client-browser-login-v1"] : []),
              ...(native?.permitted(grant) ? ["native-channels-v1"] : [])], clientGrant: { grantId, scopes, expiresAt },
            runners: [...API_CLI_IDS.flatMap(cli => apiPermitted(hostForApi(cli), grant) ? [hostForApi(cli)!.info] : []),
              ...(accountRun || accountLogin ? [accountHost!.info] : [])],
            profiles: (await listProfiles(grant)).profiles.map(p => p.id), browser: { status: "stopped" },
            guard: policy } satisfies NodeInfoResponse);
          return;
        }
        const [ids, info, desktop] = await Promise.all([profiles.list(), runnerInfo(), probeDesktop(disconnect.signal)]);
        json(res, 200, { protocolVersion: PROTOCOL_VERSION, gatewayVersion: GATEWAY_VERSION, timezone, buildId,
          nodeId: grants?.nodeId,
          capabilities: ["idle-delete", "browser-session", "strict-auth", ...(remoteRoles ? ["codex-api"] : []),
            ...(remoteRoles && apiHosts.codex ? ["codex-api-roles-v1"] : []),
            ...(remoteRoles && (apiHosts["claude-code"] || info.some(r => r.cli === "claude-code" && r.available))
              ? ["claude-api-roles-v1"] : []),
            ...(grants?.scopes.length ? ["client-pairing-v1"] : [])],
          runners: info, profiles: ids, browser: browser.status(), desktop, guard: policy } satisfies NodeInfoResponse);
        return;
      }
      if (method === "POST" && apiRoute) {
        const result = await apiRequest({ profiles, read: withProfile, change: (id, task) => mutate(id, async key => {
          requireIdle(key);
          const box = browser.status();
          if (box.status !== "stopped" && profileKey(box.profileId) === key)
            throw new GatewayError(409, "PROFILE_BUSY", "The profile is in use.");
          return task();
        }) }, apiCli, apiRoute, body, disconnect.signal, grant, routeApiHost, serviceBases(apiCli));
        json(res, apiRoute === "create" ? 201 : 200, result);
        return;
      }
      if (method === "GET" && route === "/v1/workspaces") {
        json(res, 200, { workspaces: (await profiles.listWorkspaces()).filter(id => !grant || allowedWorkspace(id)) } satisfies WorkspacesResponse);
        return;
      }
      if (method === "GET" && route === "/v1/profiles") {
        json(res, 200, await listProfiles(grant));
        return;
      }
      if (method === "GET" && route === "/v1/api-roles") {
        const result = await listProfiles(grant);
        json(res, 200, { slots: result.profiles.flatMap(profile => profile.api ? [profile.api] : []) });
        return;
      }
      const match = route?.match(/^\/v1\/profiles\/([^/]+)(?:\/(auth|logout|delete-if-idle|login(?:\/callback)?))?$/);
      if (match?.[1]) {
        const id = validateProfileId(readId(match[1]));
        if (method === "POST" && !match[2]) {
          const { cli } = parseProfileRequest(body);
          if (grant && (!accountLogin || cli !== "codex" || Object.keys(body as object).length !== 1)) fail("PAIR_FORBIDDEN");
          const profile = await mutate(id, async (key) => {
            requireIdle(key);
            const created = await profiles.create(id, cli);
            if (grant) await accountBinding(await profiles.get(id));
            else await browserProfile(id);
            return created;
          });
          json(res, 201, profile);
          return;
        }
        if (method === "GET" && match[2] === "auth") {
          const status = await withProfile(id, disconnect.signal, async (signal) => {
            const profile = await profiles.get(id);
            const profileApi = profile.cli === "codex" || profile.cli === "claude-code"
              ? await readCliApi(profile, profile.cli) : undefined;
            if (!grant && profileApi) {
              const cli = profile.cli as ApiCli;
              checkServiceApiTarget(cli, profileApi.baseUrl, serviceBases(cli));
            }
            if (grant && profileApi) {
              const roleHost = hostForApi(profile.cli as ApiCli);
              if (!roleHost || !apiPermitted(roleHost, grant)) fail("PAIR_FORBIDDEN");
              const api = await ownedApi(profile, grant, roleHost);
              checkApiTarget(api, roleHost);
              if (profile.cli === "claude-code") await probeClaudeApi(api, false, signal);
              else await probeApi(api, false, signal);
              return { status: "authenticated", updatedAt: profile.createdAt } as const;
            }
            if (grant && (accountRun || accountLogin)) {
              if (!allowedProfile(id) || profile.cli !== "codex") fail("PAIR_FORBIDDEN");
              return accountHost!.authStatus(profile, signal);
            }
            if (grant && pairedApi) fail("PAIR_FORBIDDEN");
            return runners[profile.cli].authStatus(profile, signal);
          });
          json(res, 200, status);
          return;
        }
        if (method === "POST" && match[2] === "login") {
          const key = profileKey(id);
          const input = parseLoginRequest(body);
          if (input.mode === "client-browser" && !accountLogin || !grant && loginOwners.has(key)) fail("PAIR_FORBIDDEN");
          if (grant && (jobs.has(key) || loginOwners.has(key) || loginCallbacks.has(key))) fail("PAIR_FORBIDDEN");
          if (grant) loginOwners.set(key, grant.grantId);
          try { await login(id, input, res, disconnect, session); }
          finally { if (grant) loginOwners.delete(key); }
          return;
        }
        if (method === "POST" && match[2] === "delete-if-idle") {
          const expected = (body as { instanceId?: unknown } | undefined)?.instanceId;
          if (typeof expected !== "string" || !expected) throw invalidRequest("Expected profile instanceId.");
          await mutate(id, async key => {
            requireIdle(key);
            const profile = await profiles.get(id);
            const revision = (body as { revision?: unknown }).revision;
            const profileApi = profile.cli === "codex" || profile.cli === "claude-code"
              ? await readCliApi(profile, profile.cli) : undefined;
            const roleHost = profileApi ? hostForApi(profile.cli as ApiCli) : undefined;
            const api = profileApi || pairedApi || revision !== undefined ? await ownedApi(profile, grant, roleHost) : undefined;
            const box = browser.status();
            if (profile.instanceId !== expected || (box.status !== "stopped" && profileKey(box.profileId) === key)) {
              throw new GatewayError(409, "PROFILE_CHANGED", "Profile changed or its browser is in use.");
            }
            if (api && api.revision !== revision) throw new GatewayError(409, "API_CHANGED", "The API profile changed.");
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
          if (loginOwners.get(profileKey(id)) !== grant?.grantId) fail("PAIR_FORBIDDEN");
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
        if (loginOwners.has(profileKey(input.profileId))) throw new GatewayError(409, "PROFILE_BUSY", "The profile is in use.");
        const result = await withProfile(input.profileId, disconnect.signal, async (signal) => {
          const profile = await browserProfile(input.profileId);
          signal.throwIfAborted();
          if (mutations.has(profileKey(profile.id))) throw new GatewayError(409, "PROFILE_BUSY", "The profile is changing.");
          const started = await browser.start(profile, input.idleTimeoutSec, session);
          if (grant && grants) {
            const lifetime = browser.signalFor(profile.id, session);
            const owner = new AbortController();
            const detach = grants.watch(grant, owner);
            lifetime.addEventListener("abort", detach, { once: true });
            const stop = () => {
              if (lifetime.aborted) return;
              void browser.stop(profile.id).catch(() => log("Client browser cleanup failed."));
            };
            owner.signal.addEventListener("abort", stop, { once: true });
            if (owner.signal.aborted || !grants.usable(grant)) stop();
          }
          return started;
        });
        json(res, 200, result);
        return;
      }
      if (method === "POST" && route === "/v1/browser/stop") {
        const { profileId, clearCache } = parseBrowserStopRequest(body);
        if (clearCache && profileId) {
          await mutate(profileId, async (key) => {
            requireIdle(key);
            await browserProfile(profileId);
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
        const input = parseRunRequest(body, policy);
        if (grant && !pairedApi && !allowedProfile(input.profileId)) fail("PAIR_FORBIDDEN");
        await run(input, res, disconnect, grant);
        return;
      }
      if (method === "GET" && route === "/v1/runs") {
        json(res, 200, { runs: Array.from(runs.values()).filter(run => !grant || run.owner === grant.grantId).map(run => run.info) } satisfies ListRunsResponse);
        return;
      }
      const cancel = route?.match(/^\/v1\/runs\/([^/]+)\/cancel$/)?.[1];
      if (method === "POST" && cancel) {
        const id = validateRunId(readId(cancel));
        const run = runs.get(id);
        if (!run || (grant && run.owner !== grant.grantId)) throw new GatewayError(404, "RUN_NOT_FOUND", "No active run uses this ID.");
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
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    void startup.then(() => {
      const grant = auth.check(req.headers.authorization, req.socket.remoteAddress ?? "loopback",
        digest => grants?.authenticate(digest));
      if (!grant || !native || shutdown) fail("PAIR_FORBIDDEN");
      native.attach(grant, req, socket, head);
    }).catch(error => {
      const status = error instanceof GatewayError ? error.status : 403;
      const retry = error instanceof GatewayError && error.retryAfter ? "Retry-After: " + error.retryAfter + "\r\n" : "";
      socket.end("HTTP/1.1 " + status + " Rejected\r\n" + retry + "Connection: close\r\nContent-Length: 0\r\n\r\n");
    });
  });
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
    if (options.pairing !== undefined && process.platform === "linux" && !options.clients) {
      try {
        const scopes = standardScopes(!!apiHost?.bases.size && (!!options.visibleWorkspaces?.length || !!options.nativeHost),
          options.visibleProfiles?.length ? accountHost : undefined, !!options.nativeHost);
        management = await control(profiles.home, options.pairing, scopes);
        grants = management.grants;
      } catch { log("Client pairing unavailable. Check private storage and control socket."); }
    }
    if (options.nativeHost && (options.clients?.isolated || management) && grants) {
      native = new NativeLeases({
        standard: !options.clients, accountHost, apiHost, hasWorkspaces: !!options.visibleWorkspaces?.length,
        host: options.nativeHost, grants, profiles, guard: concurrency, policy, allowedProfile, allowedWorkspace,
        busy: key => jobs.has(key) || mutations.has(key) || browserBusy(key), now: options.nativeClock,
      });
    }
    await profiles.sweepStaleTemp();
    ready();
  } catch (error) {
    await management?.close();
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
      await Promise.all([done, native?.close(), management?.close(), browser.stop(), ...pending.map((job) => job.settled),
        ...Array.from(mutations.values(), mutation => mutation.catch(() => undefined))]);
    });
  }
  return { server, address, close, profiles, browser };
}
