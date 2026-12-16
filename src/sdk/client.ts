import type {
  BrowserClipboardResponse, BrowserInputRequest, BrowserStartRequest, BrowserStartResponse, BrowserStopRequest,
  BrowserStopResponse, BrowserStreamEvent,
  BrowserTabRequest, CliId, CodexApi, CreateProfileRequest,
  DeleteProfileResponse, ListProfilesResponse, ListRunsResponse, LoginCallbackRequest, LoginCallbackResponse,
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

type StreamEvent = RunStreamEvent | LoginStreamEvent | BrowserStreamEvent;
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

  deleteIdleProfile(id: string, instanceId: string, signal?: AbortSignal): Promise<DeleteProfileResponse> {
    return this.#json("POST", profilePath(id) + "/delete-if-idle", signal, { instanceId });
  }

  info(signal?: AbortSignal): Promise<NodeInfoResponse> {
    return this.#json("GET", "/v1/info", signal);
  }

  listProfiles(signal?: AbortSignal): Promise<ListProfilesResponse> {
    return this.#json("GET", "/v1/profiles", signal);
  }

  codexApi(action: "models" | "test" | "create", config: CodexApi, signal?: AbortSignal, profile?: string): Promise<{ models: string[] }> {
    return this.#json("POST", "/v1/codex-api/" + action, signal, { ...config, profile });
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

  async #request(method: string, path: string, signal?: AbortSignal, input?: object): Promise<Response> {
    const headers: Record<string, string> = { Authorization: "Bearer " + this.#token };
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
                                      input?: object): AsyncGenerator<T> {
    const response = await this.#request(method, path, signal, input);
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
    const terminalTypes = new Set(["completed", "aborted", "error", "succeeded", "failed", "closed"]);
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
