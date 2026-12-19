import type { NativeCapabilities, NativeCreate, NativeEvent, NativeLease, NativeReply, NativeStart } from "./protocol.js";
import { NATIVE_CHANNEL, supportedNativeVersion } from "./protocol.js";
import type {
  BrowserClipboardResponse, BrowserInputRequest, BrowserStartRequest, BrowserStartResponse, BrowserStopRequest,
  BrowserStopResponse, BrowserStreamEvent,
  BrowserTabRequest, CliId, ApiCli, CodexApiAction, CodexApiDraft, CodexApiResult, CreateProfileRequest,
  DeleteProfileResponse, ListApiRolesResponse, ListProfilesResponse, ListRunsResponse, LoginCallbackRequest, LoginCallbackResponse,
  LoginStreamEvent, NodeInfoResponse, ProfileAuthStatus, ProfileLoginRequest, ProfileLogoutRequest, ProfileLogoutResponse, ProfileRecord,
  RunCancelResponse, RunChatRequest, RunStreamEvent, WorkspacesResponse,
} from "./protocol.js";

export class VagClientError extends Error {
  constructor(readonly status: number, readonly code: string, message: string,
              readonly retryAfter?: number) {
    super(message);
    this.name = "VagClientError";
  }
}

export interface VagClientOptions {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
  browserSession?: string;
}

type StreamEvent = NativeEvent | RunStreamEvent | LoginStreamEvent | BrowserStreamEvent;
const profilePath = (id: string) => "/v1/profiles/" + encodeURIComponent(id);

export function validateLocalProxyUrl(rawUrl: string): string {
  // Match the literal authority so implicit ports and alternate IP spellings are rejected.
  const match = /^(http|socks5h?):\/\/(?:127\.0\.0\.1|localhost):([0-9]+)\/?$/i.exec(rawUrl);
  const scheme = match?.[1];
  const port = Number(match?.[2]);
  if (match?.[0] !== rawUrl || !scheme || port < 1 || port > 65535) {
    throw new TypeError("Use an HTTP or SOCKS5 loopback proxy URL with an explicit port from 1 to 65535.");
  }
  return scheme.toLowerCase() + "://127.0.0.1:" + port;
}

export class VagClient {
  readonly #base: string;
  readonly #token: string;
  readonly #browserSession?: string;
  readonly #fetch: typeof fetch;

  constructor(options: VagClientOptions) {
    const url = new URL(options.baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new TypeError("Expected an HTTP(S) gateway base URL.");
    }
    this.#base = url.href.replace(/\/+$/, "");
    this.#token = options.token;
    this.#browserSession = options.browserSession;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  withBrowserSession(browserSession: string): VagClient {
    return new VagClient({ baseUrl: this.#base, token: this.#token, fetch: this.#fetch, browserSession });
  }

  deleteIdleProfile(id: string, instanceId: string, signal?: AbortSignal, revision?: string): Promise<DeleteProfileResponse> {
    return this.#json("POST", profilePath(id) + "/delete-if-idle", signal, { instanceId, revision });
  }

  activateClient(binding: import("./protocol.js").Activation, signal?: AbortSignal): Promise<import("./protocol.js").ActiveGrant> {
    const { requestId, nodeId, grantId } = binding;
    return this.#json("POST", "/v1/clients/self/activate", signal, { requestId, nodeId, grantId });
  }

  revokeSelf(signal?: AbortSignal): Promise<import("./protocol.js").RevokedGrant> {
    return this.#json("DELETE", "/v1/clients/self", signal);
  }

  info(signal?: AbortSignal): Promise<NodeInfoResponse> {
    return this.#json("GET", "/v1/info", signal);
  }

  listProfiles(signal?: AbortSignal): Promise<ListProfilesResponse> {
    return this.#json("GET", "/v1/profiles", signal);
  }

  listApiRoles(signal?: AbortSignal): Promise<ListApiRolesResponse> {
    return this.#json("GET", "/v1/api-roles", signal);
  }

  codexApi(action: CodexApiAction, config: CodexApiDraft, signal?: AbortSignal, profile?: string): Promise<CodexApiResult> {
    return this.#json("POST", "/v1/codex-api/" + action, signal, { ...config, profile: profile ?? config.profile });
  }

  apiRole(cli: ApiCli, action: CodexApiAction, config: CodexApiDraft, signal?: AbortSignal, profile?: string): Promise<CodexApiResult> {
    return this.#json("POST", "/v1/api-roles/" + cli + "/" + action, signal,
      { ...config, cli, profile: profile ?? config.profile });
  }

  claudeApi(action: CodexApiAction, config: CodexApiDraft, signal?: AbortSignal, profile?: string): Promise<CodexApiResult> {
    return this.apiRole("claude-code", action, config, signal, profile);
  }

  createProfile(id: string, cli: CliId, signal?: AbortSignal): Promise<ProfileRecord> {
    return this.#json("POST", profilePath(id), signal, { cli } satisfies CreateProfileRequest);
  }

  authStatus(id: string, signal?: AbortSignal): Promise<ProfileAuthStatus> {
    return this.#json("GET", profilePath(id) + "/auth", signal);
  }

  deleteProfile(id: string, signal?: AbortSignal): Promise<DeleteProfileResponse> {
    return this.#json("DELETE", profilePath(id), signal);
  }

  logout(id: string, input?: ProfileLogoutRequest, signal?: AbortSignal): Promise<ProfileLogoutResponse> {
    return this.#json("POST", profilePath(id) + "/logout", signal, input);
  }

  startBrowser(input: BrowserStartRequest, signal?: AbortSignal): Promise<BrowserStartResponse> {
    return this.#json("POST", "/v1/browser/start", signal, input);
  }

  stopBrowser(signal?: AbortSignal, input?: string | BrowserStopRequest): Promise<BrowserStopResponse> {
    return this.#json("POST", "/v1/browser/stop", signal, typeof input === "string" ? { profileId: input } : input);
  }

  browserStream(signal?: AbortSignal): AsyncIterable<BrowserStreamEvent> {
    return this.#stream("GET", "/v1/browser/stream", signal);
  }

  browserInput(input: BrowserInputRequest, signal?: AbortSignal): Promise<{ ok: true }> {
    return this.#json("POST", "/v1/browser/input", signal, input);
  }

  browserClipboard(profileId: string, signal?: AbortSignal): Promise<BrowserClipboardResponse> {
    return this.#json("POST", "/v1/browser/clipboard", signal, { profileId });
  }

  selectBrowserTab(input: BrowserTabRequest, signal?: AbortSignal): Promise<{ ok: true }> {
    return this.#json("POST", "/v1/browser/tab", signal, input);
  }

  login(id: string, signal?: AbortSignal): AsyncIterable<LoginStreamEvent>;
  login(id: string, input?: ProfileLoginRequest, signal?: AbortSignal): AsyncIterable<LoginStreamEvent>;
  login(id: string, input?: ProfileLoginRequest | AbortSignal, signal?: AbortSignal): AsyncIterable<LoginStreamEvent> {
    if (input instanceof AbortSignal) return this.#stream("POST", profilePath(id) + "/login", input);
    return this.#stream("POST", profilePath(id) + "/login", signal, input);
  }

  submitLoginCallback(id: string, input: LoginCallbackRequest, signal?: AbortSignal): Promise<LoginCallbackResponse> {
    return this.#json("POST", profilePath(id) + "/login/callback", signal, input);
  }

  run(input: RunChatRequest, signal?: AbortSignal): AsyncIterable<RunStreamEvent> {
    return this.#stream("POST", "/v1/runs", signal, input);
  }

  listRuns(signal?: AbortSignal): Promise<ListRunsResponse> {
    return this.#json("GET", "/v1/runs", signal);
  }

  cancel(id: string, signal?: AbortSignal): Promise<RunCancelResponse> {
    return this.#json("POST", "/v1/runs/" + encodeURIComponent(id) + "/cancel", signal);
  }

  workspaces(signal?: AbortSignal): Promise<WorkspacesResponse> {
    return this.#json("GET", "/v1/workspaces", signal);
  }

  async nativeCapabilities(signal?: AbortSignal): Promise<NativeCapabilities> {
    const info = await this.info(signal);
    if (!info.nodeId || !info.capabilities?.includes("native-channels-v1"))
      throw new VagClientError(403, "CAPABILITY_UNAVAILABLE", "Native channels are unavailable.");
    const result = await this.#json<NativeCapabilities>("GET", "/v1/native/capabilities", signal);
    if (result.version !== 1 || result.nodeId !== info.nodeId || !result.bootId || !Array.isArray(result.adapters))
      throw new VagClientError(409, "BINDING_CHANGED", "Native channel identity changed.");
    return result;
  }
  async prepareNative(input: NativeCreate, signal?: AbortSignal): Promise<NativeLease> {
    const lease = await this.#json<NativeLease>("POST", "/v1/native/leases", signal, input);
    if (!lease || lease.nodeId !== input.nodeId || lease.bootId !== input.bootId || lease.runId !== input.runId ||
        lease.bindingId !== input.bindingId || !pairId(lease.leaseId) || !lease.workspaceKey ||
        (input.remotePart === "role" ? input.workspaceKey !== lease.workspaceKey :
          input.expectedWorkspaceKey !== undefined && input.expectedWorkspaceKey !== lease.workspaceKey))
      throw new VagClientError(409, "BINDING_CHANGED", "Invalid native lease binding.");
    return lease;
  }
  nativeStatus(runId: string, signal?: AbortSignal): Promise<NativeLease> {
    return this.#json("GET", "/v1/native/leases/" + encodeURIComponent(runId), signal);
  }
  async nativeControl(lease: NativeLease, action: "renew" | "cancel" | "release", signal?: AbortSignal): Promise<NativeLease> {
    return (await this.#request("POST", nativePath(lease, action), signal, {}, lease.leaseId)).json() as Promise<NativeLease>;
  }
  async replyNative(lease: NativeLease, input: NativeReply, signal?: AbortSignal): Promise<{ accepted: true }> {
    return (await this.#request("POST", nativePath(lease, "reply"), signal, input, lease.leaseId)).json() as Promise<{ accepted: true }>;
  }
  async *startNative(lease: NativeLease, input: NativeStart, signal?: AbortSignal): AsyncGenerator<NativeEvent> {
    let seq = 0;
    for await (const e of this.#stream<NativeEvent>("POST", nativePath(lease, "start"), signal, input, lease.leaseId)) {
      if (e.runId !== lease.runId || e.leaseId !== lease.leaseId || e.seq !== ++seq)
        throw new VagClientError(409, "BINDING_CHANGED", "Invalid native event sequence.");
      if (e.type === "ready" && (e.workspaceKey !== lease.workspaceKey || e.bindingId !== lease.bindingId))
        throw new VagClientError(409, "BINDING_CHANGED", "Native channel changed workspace.");
      yield e;
    }
  }
  async openNativeChannel(lease: NativeLease, signal?: AbortSignal): Promise<import("node:stream").Duplex> {
    checkTunnel(this.#base);
    const { request } = await import("node:http");
    return new Promise((resolve, reject) => {
      const req = request(this.#base + nativePath(lease, "channel"), { signal, agent: false, headers: {
        Connection: "Upgrade", Upgrade: NATIVE_CHANNEL, Authorization: "Bearer " + this.#token,
        "X-VAG-Lease-Id": lease.leaseId,
      } });
      req.setTimeout(10000, () => req.destroy(new Error("Channel timeout.")));
      req.once("error", reject);
      req.once("response", res => {
        res.resume();
        reject(new VagClientError(res.statusCode ?? 0, "CHANNEL_LOST", "Native channel rejected.",
          Number(res.headers["retry-after"]) || undefined));
      });
      req.once("upgrade", (res, socket, head) => {
        if (res.statusCode !== 101 || res.headers.upgrade !== NATIVE_CHANNEL) {
          socket.destroy();
          return reject(new VagClientError(0, "CHANNEL_LOST", "Unexpected native channel handshake."));
        }
        socket.setTimeout(0);
        socket.on("error", () => socket.destroy());
        if (head.length) socket.unshift(head);
        if (signal) {
          const close = () => socket.destroy();
          signal.addEventListener("abort", close, { once: true });
          socket.once("close", () => signal.removeEventListener("abort", close));
          if (signal.aborted) close();
        }
        resolve(socket);
      });
      req.end();
    });
  }

  async #request(method: string, path: string, signal?: AbortSignal, input?: object, leaseId?: string): Promise<Response> {
    const headers: Record<string, string> = { Authorization: "Bearer " + this.#token };
    if (leaseId) headers["X-VAG-Lease-Id"] = leaseId;
    if (this.#browserSession) headers["X-Vag-Browser-Session"] = this.#browserSession;
    if (input) headers["Content-Type"] = "application/json";
    const response = await this.#fetch(this.#base + path, {
      method, headers, signal, redirect: "error", body: input ? JSON.stringify(input) : undefined,
    });
    if (response.ok) return response;
    const data = await response.json().catch(() => null) as
      { error?: { code?: unknown; message?: unknown } } | null;
    const retry = response.headers.get("Retry-After");
    throw new VagClientError(response.status, typeof data?.error?.code === "string" ? data.error.code : "HTTP_ERROR",
      typeof data?.error?.message === "string" ? data.error.message : "Gateway HTTP " + response.status + ".",
      retry && /^\d+$/.test(retry) ? Number(retry) : undefined);
  }

  async #json<T>(method: string, path: string, signal?: AbortSignal, input?: object): Promise<T> {
    return (await this.#request(method, path, signal, input)).json() as Promise<T>;
  }

  async *#stream<T extends StreamEvent>(method: "GET" | "POST", path: string, signal?: AbortSignal,
                                      input?: object, leaseId?: string): AsyncGenerator<T> {
    const response = await this.#request(method, path, signal, input, leaseId);
    if (!response.body || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get("Content-Type") ?? "")) {
      await response.body?.cancel();
      throw new VagClientError(response.status, "BAD_RESPONSE", "Expected an SSE response.");
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    let data: string[] = [];
    let size = 0;
    let eventName = "";
    let terminal = false;
    const terminalTypes = new Set([...(leaseId ? ["released", "unknown"] : []), "completed", "aborted", "error", "succeeded", "failed", "closed"]);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        const block = pending + decoder.decode(value, { stream: !done });
        const endings = /\r\n|\r|\n/g;
        let off = 0;
        for (let match = endings.exec(block); match; match = endings.exec(block)) {
          // A CR at the chunk boundary might be the first byte of CRLF.
          if (!done && match[0] === "\r" && endings.lastIndex === block.length) break;
          const line = block.slice(off, match.index);
          off = endings.lastIndex;
          if (!line) {
            if (data.length) {
              const event = parseEvent<T>(data.join("\n"), eventName);
              terminal ||= terminalTypes.has(event.type);
              yield event;
            }
            data = [];
            size = 0;
            eventName = "";
            continue;
          }
          const sep = line.indexOf(":");
          const field = sep < 0 ? line : line.slice(0, sep);
          const fieldValue = sep < 0 ? "" : line.slice(sep + 1).replace(/^ /, "");
          if (field === "event") eventName = fieldValue;
          if (field === "data") {
            size += fieldValue.length + 1;
            data.push(fieldValue);
          }
          if (size > 16 * 1024 ** 2) throw new VagClientError(200, "BAD_EVENT", "SSE event is too large.");
        }
        pending = block.slice(off);
        if (pending.length > 16 * 1024 ** 2) throw new VagClientError(200, "BAD_EVENT", "SSE line is too large.");
        if (done) break;
      }
      signal?.throwIfAborted();
      if (!terminal) throw new VagClientError(200, "INCOMPLETE_STREAM", "The gateway stream ended before a terminal event.");
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
}

function parseEvent<T extends StreamEvent>(data: string, name: string): T {
  try {
    const event = JSON.parse(data) as { type?: unknown } | null;
    if (typeof event?.type === "string" && (!name || name === "message" || name === event.type)) {
      return event as T;
    }
  } catch { /* An invalid event below uses a stable client error. */ }
  throw new VagClientError(200, "BAD_EVENT", "The gateway sent an invalid SSE event.");
}

import { PAIR_COMMAND, PAIR_LIMIT, pairId, validPairRequest } from "./protocol.js";
import type { PairRequest, PairResponse, ClientScope } from "./protocol.js";

export function parsePairResponse(stdout: string, request: PairRequest): PairResponse {
  const invalid = () => new VagClientError(0, "PAIR_INVALID", "Invalid pairing response.");
  if (new TextEncoder().encode(stdout).length > PAIR_LIMIT || !/^\{[^\r\n]*\}\r?\n?$/.test(stdout)) throw invalid();
  let r;
  try { r = JSON.parse(stdout); } catch { throw invalid(); }
  if (r.version !== 1 || (r.requestId !== request.requestId && !(r.requestId === "" && r.error))) throw invalid();
  if (r.error) {
    const { code, retryAfterSec } = r.error;
    if (!["PAIR_PENDING", "PAIR_DISABLED", "PAIR_UNSUPPORTED", "PAIR_FORBIDDEN", "PAIR_INVALID",
      "PAIR_EXPIRED", "PAIR_NODE_CHANGED", "PAIR_RATE_LIMIT", "PAIR_STORAGE"].includes(code)) throw invalid();
    throw new VagClientError(0, code, "Client pairing failed.", Number.isSafeInteger(retryAfterSec) ? retryAfterSec : undefined);
  }
  if (r.clientId !== request.clientId || !pairId(r.nodeId) || !pairId(r.grantId) ||
      typeof r.token !== "string" || !/^[a-zA-Z0-9_-]{43,256}$/.test(r.token) ||
      !Array.isArray(r.scopes) || !r.scopes.length || r.scopes.some((s: ClientScope) => !request.scopes.includes(s)) ||
      new Set(r.scopes).size !== r.scopes.length || !Number.isSafeInteger(r.activateBy) ||
      !Number.isSafeInteger(r.expiresAt) || r.activateBy >= r.expiresAt ||
      Object.keys(r).some(k => !["version", "clientId", "requestId", "nodeId", "grantId", "scopes",
        "token", "activateBy", "expiresAt"].includes(k))) throw invalid();
  if (request.expectedNodeId && request.expectedNodeId !== r.nodeId)
    throw new VagClientError(0, "PAIR_NODE_CHANGED", "The paired node changed.");
  return r;
}

function checkTunnel(base: string) {
  if (!/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9][0-9]{0,4}\/?$/.test(base) || Number(base.split(":").at(-1)?.replace("/", "")) > 65535)
    throw new VagClientError(0, "PAIR_FORBIDDEN", "Use a loopback SSH tunnel.");
}

import type { PairBinding, PairCommitState, PairRecovery } from "./protocol.js";

export interface PairTransport {
  signal?: AbortSignal;
  ssh(command: typeof PAIR_COMMAND, stdin: string): Promise<string>;
  stageEncrypted(response: PairResponse): Promise<void>;
  // The host must compare the staged connection revision in the commit transaction.
  commit(info: NodeInfoResponse): Promise<void>;
  inspectCommit?(binding: PairBinding): Promise<PairCommitState>;
  readRecovery?(binding: PairBinding): Promise<PairRecovery | undefined>;
  markRecovery?(binding: PairBinding, state: PairRecovery): Promise<void>;
  clearRecovery?(binding: PairBinding): Promise<void>;
  baseUrl: string;
  fetch?: typeof fetch;
}
type RecoveryHost = Omit<PairTransport, "ssh" | "stageEncrypted">;
type Reason = Extract<PairRecovery, { reason: string }>["reason"];
export class PairRecoveryError extends VagClientError {
  constructor(code: "PAIR_COMMIT_UNKNOWN" | "PAIR_REVOKE_UNCONFIRMED", readonly binding: PairBinding,
      readonly expiresAt: number, readonly originalCode: Reason) {
    super(0, code, code === "PAIR_COMMIT_UNKNOWN" ? "Check the saved connection before retrying." :
      "Check this grant with the gateway owner before retrying.");
  }
}

const flights = new Map<string, Promise<VagClient>>();
const phases = new WeakMap<PairResponse, PairRecovery>();
function oncePerBinding(key: string, action: () => Promise<VagClient>) {
  const running = flights.get(key);
  if (running) return running;
  const job = Promise.resolve().then(action).finally(() => flights.delete(key));
  flights.set(key, job);
  return job;
}

export function resumePairing(host: RecoveryHost, pending: PairResponse, required: ClientScope[] = ["node:read"]) {
  checkTunnel(host.baseUrl);
  const { nodeId, clientId, requestId, grantId } = pending;
  const binding = Object.freeze({ nodeId, clientId, requestId, grantId });
  return oncePerBinding(JSON.stringify([host.baseUrl, binding]), () => recover(host, pending, binding, required));
}

async function recover(host: RecoveryHost, p: PairResponse, binding: PairBinding, required: ClientScope[], stageFailed = false) {
  checkTunnel(host.baseUrl);
  const client = new VagClient({ baseUrl: host.baseUrl, token: p.token, fetch: host.fetch });
  const unknown = () => new PairRecoveryError("PAIR_COMMIT_UNKNOWN", binding, p.expiresAt, "PAIR_STORAGE");
  async function mark(state: PairRecovery) {
    phases.set(p, state);
    await host.markRecovery?.(binding, state);
  }
  const clear = async () => { try { await host.clearRecovery?.(binding); } catch { /* retain terminal marker */ } };
  const valid = (g?: import("./protocol.js").ClientGrant) => g?.grantId === p.grantId && g?.expiresAt === p.expiresAt &&
    Array.isArray(g.scopes) && g.scopes.length === p.scopes.length && p.scopes.every(s => g.scopes.includes(s));
  class InvalidGrant extends VagClientError {}
  async function verify(signal?: AbortSignal) {
    const info = await client.info(signal);
    if (info?.nodeId && info.nodeId !== p.nodeId) throw new VagClientError(403, "PAIR_NODE_CHANGED", "Check the SSH host before recovery.");
    if (info?.protocolVersion !== "1.0" || !Array.isArray(info.capabilities) ||
        !info.capabilities.includes("client-pairing-v1") || info.nodeId !== p.nodeId || !valid(info.clientGrant))
      throw new InvalidGrant(403, "PAIR_NODE_CHANGED", "Could not verify client authorization.");
    return info;
  }
  async function revoke(reason: Reason, missing: ClientScope[] = []): Promise<never> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => { controller.abort(); reject(new Error()); }, 5000);
        }),
        (async () => {
          await mark({ phase: "revoking", reason }).catch(() => {});
          controller.signal.throwIfAborted();
          const receipt = await client.revokeSelf(controller.signal);
          if (receipt?.grantId !== binding.grantId || receipt?.state !== "revoked") throw new Error();
        })(),
      ]);
    } catch {
      throw new PairRecoveryError("PAIR_REVOKE_UNCONFIRMED", binding, stageFailed ? p.activateBy : p.expiresAt, reason);
    } finally { clearTimeout(timer); }
    await mark({ phase: "revoked", reason }).catch(() => {});
    await clear();
    if (reason === "PAIR_CANCELLED") throw new DOMException("Pairing cancelled.", "AbortError");
    throw new VagClientError(reason === "PAIR_STORAGE" ? 0 : 403, reason,
      missing.length ? "Missing scopes: " + missing.join(", ") : "Pairing failed. New authorization revoked.");
  }
  async function committed() {
    await mark({ phase: "committed" }).catch(() => {});
    await clear();
    return client;
  }
  async function inspect() {
    let state: PairCommitState | undefined;
    try { state = await host.inspectCommit?.(binding); } catch { throw unknown(); }
    if (state === "rolled-back") return revoke("PAIR_STORAGE");
    if (state !== "committed") throw unknown();
    await verify();
    return committed();
  }
  if (stageFailed) return revoke("PAIR_STORAGE");
  let recovery: PairRecovery | undefined;
  try { recovery = phases.get(p) ?? await host.readRecovery?.(binding); } catch { throw unknown(); }
  if (recovery?.phase === "committing") return inspect();
  if (recovery?.phase === "committed") { await verify(); return committed(); }
  if (recovery?.phase === "revoking") return revoke(recovery.reason);
  if (recovery?.phase === "revoked") throw new VagClientError(0, recovery.reason, "Authorization already revoked.");
  const missing = [...new Set<ClientScope>(["node:read", ...required])].filter(s => !p.scopes.includes(s));
  if (missing.length) return revoke("PAIR_FORBIDDEN", missing);
  const signal = host.signal;
  let info: NodeInfoResponse;
  try {
    signal?.throwIfAborted();
    const active = await client.activateClient(p, signal);
    if (active?.nodeId && active.nodeId !== p.nodeId)
      throw new VagClientError(403, "PAIR_NODE_CHANGED", "Check the SSH host before recovery.");
    if (active?.state !== "active" || active.nodeId !== p.nodeId || !valid(active))
      throw new InvalidGrant(403, "PAIR_NODE_CHANGED", "Could not verify client authorization.");
    info = await verify(signal);
  } catch (error) {
    if (error instanceof VagClientError && error.code === "PAIR_NODE_CHANGED") {
      if (error instanceof InvalidGrant) return revoke("PAIR_NODE_CHANGED");
      throw new VagClientError(403, "PAIR_NODE_CHANGED", "Check the SSH host before recovery.");
    }
    if (signal?.aborted) return revoke("PAIR_CANCELLED");
    throw error;
  }
  if (signal?.aborted) return revoke("PAIR_CANCELLED");
  try { await mark({ phase: "committing" }); } catch { return revoke("PAIR_STORAGE"); }
  if (signal?.aborted) return revoke("PAIR_CANCELLED");
  try { await host.commit(info); } catch { return inspect(); }
  return committed();
}

export async function pairClient(transport: PairTransport, request: PairRequest, required?: ClientScope[]) {
  checkTunnel(transport.baseUrl);
  transport.signal?.throwIfAborted();
  if (!validPairRequest(request)) throw new VagClientError(0, "PAIR_INVALID", "Invalid pairing request.");
  const input = JSON.stringify(request) + "\n";
  if (new TextEncoder().encode(input).length > PAIR_LIMIT) throw new VagClientError(0, "PAIR_INVALID", "Pairing request too large.");
  return oncePerBinding(JSON.stringify([transport.baseUrl, request.clientId, request.requestId, request.expectedNodeId, required, request.scopes]), async () => {
    let stdout: string;
    try { stdout = await transport.ssh(PAIR_COMMAND, input); }
    catch { throw new VagClientError(0, "PAIR_UNSUPPORTED", "Could not execute pairing command."); }
    const pending = parsePairResponse(stdout, request);
    try { await transport.stageEncrypted(pending); }
    catch {
      const { nodeId, clientId, requestId, grantId } = pending;
      return recover(transport, pending, { nodeId, clientId, requestId, grantId }, [], true);
    }
    return resumePairing(transport, pending, required);
  });
}

function nativePath(lease: NativeLease, operation: string) {
  return "/v1/native/leases/" + encodeURIComponent(lease.runId) + "/" + operation;
}

export function negotiateNative(remote: NativeCapabilities, local: NativeCapabilities, part: "role" | "executor",
    cli: NativeCreate["cli"], mode: NativeCreate["permissionMode"]) {
  const eligible = (caps: NativeCapabilities, direction: string) => caps?.version === 1 && !!caps.nodeId && !!caps.bootId &&
    Array.isArray(caps.adapters) && caps.adapters.find(a => a?.available === true && a.cli === cli &&
      a.transport === (cli === "codex" ? "codex-exec-ws" : "claude-mcp-stdio") && a.remotePart === direction &&
      supportedNativeVersion(cli, a.cliVersion) && Array.isArray(a.permissions) && a.permissions.includes(mode) &&
      Array.isArray(a.features) && a.features.includes("workspace-bound") && a.features.includes("cancel"));
  if (!["role", "executor"].includes(part) || !["codex", "claude-code"].includes(cli) ||
      !["plan", "default", "auto"].includes(mode)) return;
  const a = eligible(remote, part), b = eligible(local, part === "role" ? "executor" : "role");
  if (a && b && a.transport === b.transport && a.cliVersion === b.cliVersion) return a.transport;
}
