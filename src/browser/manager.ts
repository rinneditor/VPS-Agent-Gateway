import { setTimeout as delay } from "node:timers/promises";
import { dispatchBrowserInput } from "./input.js";
import { CDP_PORT } from "./native.js";
import type { CdpTransport } from "./cdp.js";
import { GatewayError } from "../security/guard.js";
import { AUTHORIZATION_CODE } from "../security/oauth.js";
import type { Profile } from "../security/profiles.js";
import { BROWSER_HEIGHT, BROWSER_TEXT_LIMIT, BROWSER_WIDTH } from "../sdk/protocol.js";
import type { BrowserInputRequest, BrowserStartResponse, BrowserStatus, BrowserStreamEvent, BrowserTabRequest } from "../sdk/protocol.js";
import { signalWithTimeout } from "../runners/process.js";
import { startScreencast } from "./screencast.js";
import type { Screencast } from "./screencast.js";

export { CDP_PORT, findExecutable, loopbackPortAvailable, nativeBrowserDriver } from "./native.js";

export const DEFAULT_BROWSER_IDLE_SEC = 300;
export const MAX_BROWSER_IDLE_SEC = 600;
const CDP_HTTP = "http://127.0.0.1:" + CDP_PORT;
const CDP_WS = "ws://127.0.0.1:" + CDP_PORT + "/devtools/";
const TAB_ID = /^[A-Za-z0-9_-]{1,128}$/;
const dimensions = { width: BROWSER_WIDTH, height: BROWSER_HEIGHT };
const AGY_CALLBACK = new URL("https://antigravity.google/oauth-callback");
const AGY_CODE_FROM_PAGE = String.raw`(async () => {
  function onCallbackPage() {
    const query = new URLSearchParams(location.search);
    return location.origin === "https://antigravity.google" && location.pathname === "/oauth-callback" &&
      !location.hash && !query.has("state") && !query.has("code") && !query.has("error");
  }
  if (!onCallbackPage()) return;

  function visibleCode() {
    const format = /^4\/[A-Za-z0-9._~+/=-]{20,510}$/;
    const candidates = new Set();
    const elements = document.querySelectorAll("input[readonly], textarea[readonly], body, main, section, div, p, span, pre, code, output");
    for (const element of elements) {
      if (!element.getClientRects().length || getComputedStyle(element).visibility !== "visible" ||
          element.querySelector("button, a, [role=button]")) continue;
      const text = (element.readOnly ? element.value : element.innerText)?.trim();
      if (!text?.startsWith("4/") || text.length > 1024) continue;
      // Join line breaks inside a code block. Whitespace within a line invalidates the candidate.
      const code = text.replace(/[ \t]*\r?\n[ \t]*/g, "");
      if (format.test(code)) candidates.add(code);
    }
    if (!candidates.size) {
      const lines = (document.body?.innerText ?? "").split(/\r?\n/);
      lines.forEach((line, index) => {
        const code = line.trim();
        const next = lines[index + 1]?.trim() ?? "";
        // A plausible continuation needs a complete container, rather than a prefix from the body.
        if (format.test(code) && !/^[A-Za-z0-9._~+/=-]+$/.test(next)) candidates.add(code);
      });
    }
    let longest;
    for (const code of candidates) if (!longest || code.length > longest.length) longest = code;
    if (longest && [...candidates].every(code => longest.startsWith(code))) return longest;
  }

  // The hosted page may render or reflow the code after the navigation event.
  const deadline = Date.now() + 3800;
  let previous;
  while (onCallbackPage()) {
    const code = visibleCode();
    if (code && code === previous) return code;
    if (Date.now() >= deadline) return;
    previous = code;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
})()`;

export interface BrowserHandle {
  closed?: Promise<unknown>;
  stop(): Promise<void>;
}

export interface BrowserDriver {
  start(profile: Profile, signal: AbortSignal): Promise<BrowserHandle>;
  fetch(url: string, options: RequestInit): Promise<Response>;
  connect(url: string, signal: AbortSignal): Promise<CdpTransport>;
}

export interface OAuthCodeRelay {
  waitForCode(signal: AbortSignal): Promise<string>;
}

interface Target { id: string; url: string; title: string; opener?: string }
interface GoogleRelay {
  state: string;
  tabs: Set<string>;
  watched: WeakSet<CdpTransport>;
  inspected: WeakSet<CdpTransport>;
  removeListeners: (() => void)[];
  received: AbortController;
  code?: string;
}
type WriteEvent = (event: BrowserStreamEvent, signal: AbortSignal) => Promise<void>;
type Tabs = Extract<BrowserStreamEvent, { type: "tabs" }>;

interface Viewer {
  write: WriteEvent;
  signal: AbortSignal;
  cancel: AbortController;
  seq: number;
  lastTabs?: string;
  pendingTabs?: Tabs;
  writingTabs?: Promise<void>;
}

interface BrowserBox {
  session?: string;
  profileId: string;
  lifetime: AbortController;
  opening: Promise<BrowserStartResponse>;
  stopping?: Promise<void>;
  handle?: BrowserHandle;
  root?: CdpTransport;
  tabs: Map<string, Target>;
  followedPopups: Set<string>;
  activeTab?: string;
  page?: CdpTransport;
  viewer?: Viewer;
  cast?: Screencast;
  googleRelay?: GoogleRelay;
  queue: Promise<unknown>;
  idleSec: number;
  expiresAt?: number;
  timeout?: NodeJS.Timeout;
}

function unavailable(): GatewayError {
  return new GatewayError(409, "BROWSER_REQUIRED", "Start an authorization browser for this profile first.");
}

function tabMissing(): GatewayError {
  return new GatewayError(404, "BROWSER_TAB_NOT_FOUND", "The authorization tab is no longer available.");
}

function targetOf(value: unknown): Target | undefined {
  const tab = value as { id?: unknown; targetId?: unknown; type?: string; url?: string; title?: string; openerId?: string } | null;
  const id = tab?.targetId ?? tab?.id;
  if (tab?.type !== "page" || typeof id !== "string" || !TAB_ID.test(id)) return;
  return { id, url: typeof tab.url === "string" ? tab.url : "",
    title: typeof tab.title === "string" ? tab.title.slice(0, 256) : "", opener: tab.openerId };
}

function originOf(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.origin : "";
  } catch { return ""; }
}

function agyCallbackUrl(value: unknown): URL | undefined {
  if (typeof value !== "string") return;
  try {
    const url = new URL(value);
    if (url.origin === AGY_CALLBACK.origin && url.pathname === AGY_CALLBACK.pathname &&
        !url.username && !url.password && !url.hash) return url;
  } catch { /* Invalid URLs cannot be authorization callbacks. */ }
}

function receiveGoogleCode(authorization: GoogleRelay, code: string): void {
  if (authorization.code) return;
  authorization.code = code;
  authorization.received.abort();
}

function observeGoogleCallback(authorization: GoogleRelay, value: unknown): void {
  if (authorization.code || typeof value !== "string") return;
  const url = agyCallbackUrl(value);
  if (!url) return;
  const states = url.searchParams.getAll("state");
  const codes = url.searchParams.getAll("code");
  if (states.length === 1 && states[0] === authorization.state && codes.length === 1 && AUTHORIZATION_CODE.test(codes[0]!)) {
    receiveGoogleCode(authorization, codes[0]!);
  }
}

function untilAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

async function waitForWrite(write: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const abort = () => reject(new Error("The frame delivery was cancelled."));
    signal.addEventListener("abort", abort, { once: true });
    void write.finally(() => signal.removeEventListener("abort", abort)).then(resolve, reject);
  });
}

export class BrowserManager {
  #box?: BrowserBox;

  constructor(readonly driver: BrowserDriver, readonly startupTimeoutMs = 20000) {}

  status(): BrowserStatus {
    const box = this.#box;
    if (!box) return { status: "stopped" };
    if (box.stopping) return { status: "stopping", profileId: box.profileId };
    if (box.expiresAt === undefined) return { status: "starting", profileId: box.profileId };
    return { status: "running", profileId: box.profileId, ...dimensions, expiresAt: box.expiresAt };
  }

  #require(profileId?: string): BrowserBox {
    const box = this.#box;
    if (!box || box.stopping || box.expiresAt === undefined || box.expiresAt <= Date.now() ||
        (profileId !== undefined && box.profileId !== profileId)) throw unavailable();
    return box;
  }

  assertSession(session?: string): void {
    if (this.#box && this.#box.session !== session) {
      throw new GatewayError(409, "BROWSER_BUSY", "Another operation owns this browser.");
    }
  }

  signalFor(profileId: string, session?: string): AbortSignal {
    this.assertSession(session);
    return this.#require(profileId).lifetime.signal;
  }

  async start(profile: Profile, idleSec = DEFAULT_BROWSER_IDLE_SEC, session?: string): Promise<BrowserStartResponse> {
    if (!Number.isInteger(idleSec) || idleSec < 1 || idleSec > MAX_BROWSER_IDLE_SEC) {
      throw new GatewayError(400, "INVALID_BROWSER_TIMEOUT", "Browser idle timeout must be from 1 to 600 seconds.");
    }
    let box = this.#box;
    if (box?.expiresAt !== undefined && box.expiresAt <= Date.now()) {
      await this.stop(box.profileId, "idle_timeout");
      box = this.#box;
    }
    if (box) {
      if (box.profileId !== profile.id || box.stopping || box.session !== session) {
        throw new GatewayError(409, "BROWSER_BUSY", "An authorization browser is reserved by another operation.");
      }
      await box.opening;
      box.lifetime.signal.throwIfAborted();
      box.idleSec = idleSec;
      return this.#refresh(box);
    }
    const current: BrowserBox = {
      profileId: profile.id, idleSec, session, lifetime: new AbortController(), tabs: new Map(), followedPopups: new Set(),
      queue: Promise.resolve(), opening: Promise.resolve().then(() => this.#open(profile, current)),
    };
    this.#box = current;
    return current.opening;
  }

  async #open(profile: Profile, box: BrowserBox): Promise<BrowserStartResponse> {
    const signal = signalWithTimeout(box.lifetime.signal, this.startupTimeoutMs);
    const ended = () => {
      if (this.#box === box) void this.stop(box.profileId, "browser_exited").catch(() => undefined);
    };
    try {
      const handle = box.handle = await this.driver.start(profile, signal);
      const handleEnded = () => { if (box.handle === handle) ended(); };
      void handle.closed?.then(handleEnded, handleEnded);
      const root = box.root = await this.driver.connect(await this.#waitForCdp(signal), signal);
      void root.closed.then(() => { if (box.root === root) ended(); });
      box.root.on("Target.targetCreated", (event) => this.#updateTarget(box, event));
      box.root.on("Target.targetInfoChanged", (event) => this.#updateTarget(box, event));
      box.root.on("Target.targetDestroyed", (event) => this.#removeTarget(box, event));
      await box.root.send("Target.setDiscoverTargets", { discover: true }, signal);
      for (const tab of await this.#list(signal)) {
        if (!box.tabs.has(tab.id)) box.tabs.set(tab.id, tab);
      }
      box.activeTab = box.tabs.keys().next().value;
      signal.throwIfAborted();
      return this.#refresh(box);
    } catch (error) {
      const { root, handle } = box;
      box.root = undefined;
      box.handle = undefined;
      root?.close();
      await handle?.stop().catch(() => undefined);
      if (this.#box === box && !box.stopping) this.#box = undefined;
      if (error instanceof GatewayError) throw error;
      throw new GatewayError(503, "BROWSER_START_FAILED", "The authorization browser did not become ready.");
    }
  }

  #refresh(box: BrowserBox): BrowserStartResponse {
    clearTimeout(box.timeout);
    const expiresAt = box.expiresAt = Date.now() + box.idleSec * 1000;
    box.timeout = setTimeout(() => {
      if (this.#box === box) void this.stop(box.profileId, "idle_timeout").catch(() => undefined);
    }, box.idleSec * 1000).unref();
    return { status: "running", profileId: box.profileId, ...dimensions, expiresAt };
  }

  #queue<T>(box: BrowserBox, action: () => Promise<T>): Promise<T> {
    const result = box.queue.then(action);
    box.queue = result.catch(() => undefined);
    return result;
  }

  async #json(path: string, signal: AbortSignal, method = "GET"): Promise<unknown> {
    const response = await this.driver.fetch(CDP_HTTP + path, { method, signal, redirect: "error" });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Chrome rejected a debugging request.");
    }
    return response.json() as Promise<unknown>;
  }

  async #waitForCdp(signal: AbortSignal): Promise<string> {
    for (;;) {
      signal.throwIfAborted();
      try {
        const info = await this.#json("/json/version", signalWithTimeout(signal, 1000)) as { webSocketDebuggerUrl?: string };
        const prefix = CDP_WS + "browser/";
        const url = info.webSocketDebuggerUrl;
        if (typeof url === "string" && url.startsWith(prefix) && TAB_ID.test(url.slice(prefix.length))) return url;
      } catch { signal.throwIfAborted(); }
      await delay(100, undefined, { signal });
    }
  }

  async #list(signal: AbortSignal): Promise<Target[]> {
    const list = await this.#json("/json/list", signal);
    return Array.isArray(list) ? list.flatMap((value: unknown) => targetOf(value) ?? []) : [];
  }

  #updateTarget(box: BrowserBox, event: unknown): void {
    const tab = targetOf((event as { targetInfo?: unknown } | null)?.targetInfo);
    if (box.lifetime.signal.aborted || !tab) return;
    box.tabs.set(tab.id, tab);
    const opener = tab.opener;
    const relay = box.googleRelay;
    if (relay && opener && relay.tabs.has(opener)) relay.tabs.add(tab.id);
    if (relay?.tabs.has(tab.id)) observeGoogleCallback(relay, tab.url);
    const follows = box.viewer && opener && opener === box.activeTab && originOf(tab.url).startsWith("https:") &&
      !box.followedPopups.has(tab.id);
    if (follows) {
      box.followedPopups.add(tab.id);
      void this.#queue(box, async () => {
        if (opener === box.activeTab && box.viewer && !box.lifetime.signal.aborted) {
          await this.#activate(box, tab.id, box.lifetime.signal);
        }
      }).catch(() => undefined);
    } else if (!box.activeTab && box.viewer && box.expiresAt !== undefined) {
      void this.#queue(box, async () => {
        if (!box.activeTab) await this.#activate(box, tab.id, box.lifetime.signal);
      }).catch(() => undefined);
    }
    this.#publishTabs(box);
  }

  #removeTarget(box: BrowserBox, event: unknown): void {
    const id = (event as { targetId?: string } | null)?.targetId;
    if (!id || !box.tabs.delete(id)) return;
    box.followedPopups.delete(id);
    if (id !== box.activeTab) { this.#publishTabs(box); return; }
    void this.#queue(box, async () => {
      if (box.activeTab !== id || box.lifetime.signal.aborted) return;
      await this.#stopCast(box);
      box.page?.close();
      box.page = undefined;
      box.activeTab = box.tabs.keys().next().value;
      this.#publishTabs(box);
      if (box.viewer && box.activeTab) await this.#activate(box, box.activeTab, box.lifetime.signal);
    }).catch(() => box.viewer?.cancel.abort("browser_stream_failed"));
  }

  async #activate(box: BrowserBox, id: string, signal: AbortSignal, navigate?: string): Promise<CdpTransport> {
    signal.throwIfAborted();
    if (!box.tabs.has(id)) throw tabMissing();
    const current = box.activeTab === id ? box.page : undefined;
    const page = current ?? await this.driver.connect(CDP_WS + "page/" + id, signalWithTimeout(signal, 5000));
    try {
      if (!current) await page.send("Emulation.setDeviceMetricsOverride",
        { ...dimensions, deviceScaleFactor: 1, mobile: false }, signal);
      const relay = box.googleRelay;
      if (relay?.tabs.has(id) && !relay.watched.has(page) && !relay.code) {
        await this.#watchGoogleNavigation(relay, page, id, signal);
      }
      if (navigate) {
        const navigation = await page.send<{ errorText?: string }>("Page.navigate", { url: navigate }, signal);
        if (navigation?.errorText && navigation.errorText !== "net::ERR_ABORTED") {
          throw new Error("Chrome could not navigate to the authorization page.");
        }
      }
      await page.send("Page.bringToFront", {}, signal);
      if (!current) {
        await this.#stopCast(box);
        box.page?.close();
        box.page = page;
        box.activeTab = id;
        void page.closed.then(() => {
          if (box.page === page && !box.lifetime.signal.aborted) {
            void this.#queue(box, async () => {
              if (box.page !== page) return;
              await this.#stopCast(box);
              box.page = undefined;
            }).catch(() => undefined);
          }
        });
      }
      this.#publishTabs(box);
      await this.#startCast(box);
      return page;
    } catch (error) {
      if (!current && box.page !== page) page.close();
      throw error;
    }
  }

  async #watchGoogleNavigation(relay: GoogleRelay, page: CdpTransport, tab: string, signal: AbortSignal): Promise<void> {
    relay.watched.add(page);
    const tree = await page.send<{ frameTree?: { frame?: { id?: string } } }>("Page.getFrameTree", {}, signal);
    const frameId = tree?.frameTree?.frame?.id ?? tab;
    relay.removeListeners.push(page.on("Network.requestWillBeSent", (value) => {
      const request = value as { type?: string; frameId?: string; request?: { url?: string } } | null;
      if (request?.type === "Document" && request.frameId === frameId) observeGoogleCallback(relay, request.request?.url);
    }), page.on("Page.frameNavigated", (value) => {
      const frame = (value as { frame?: { id?: string; parentId?: string; url?: string } } | null)?.frame;
      if (frame?.id === frameId && !frame.parentId) observeGoogleCallback(relay, frame.url);
    }));
    await page.send("Network.enable", { maxPostDataSize: 0 }, signal);
    await page.send("Page.enable", {}, signal);
  }

  async #newTab(url: string, signal: AbortSignal): Promise<Target> {
    const path = "/json/new?" + encodeURIComponent(url);
    const fetchTab = (method: string) => this.driver.fetch(CDP_HTTP + path, { method, signal, redirect: "error" });
    let response = await fetchTab("PUT");
    if (response.status === 405) {
      await response.body?.cancel();
      response = await fetchTab("GET");
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Chrome did not open the authorization page.");
    }
    const value = await response.json() as { id?: unknown };
    if (typeof value?.id !== "string" || !TAB_ID.test(value.id)) throw new Error("Chrome did not return a tab ID.");
    try {
      const activated = await this.driver.fetch(CDP_HTTP + "/json/activate/" + encodeURIComponent(value.id), {
        method: "GET", signal: signalWithTimeout(signal, 1000), redirect: "error",
      });
      await activated.body?.cancel();
    } catch { /* Chrome has already created the page. */ }
    return { id: value.id, title: "", url };
  }

  async openUrlViaCdp(url: string, signal?: AbortSignal): Promise<OAuthCodeRelay | void> {
    const forbidden = new GatewayError(403, "OAUTH_URL_FORBIDDEN", "OAuth URLs must use HTTPS without embedded credentials.");
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw forbidden; }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || /[\s\\]/.test(url)) throw forbidden;
    const box = this.#require();
    const lifetime = box.lifetime.signal;
    const operation = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
    const state = parsed.searchParams.get("state");
    const google = parsed.origin === "https://accounts.google.com" && state && parsed.searchParams.get("redirect_uri") === AGY_CALLBACK.href;
    const relay = await this.#queue(box, async () => {
      const timeout = signalWithTimeout(operation, 8000);
      try {
        const blank = (await this.#list(timeout)).find((tab) => tab.url === "about:blank");
        const tab = blank ?? await this.#newTab(google ? "about:blank" : url, timeout);
        if (!box.tabs.has(tab.id)) box.tabs.set(tab.id, tab);
        if (google && state) box.googleRelay = {
          state, tabs: new Set([tab.id]), watched: new WeakSet(), inspected: new WeakSet(),
          removeListeners: [], received: new AbortController(),
        };
        await this.#activate(box, tab.id, timeout, (blank || google) ? url : undefined);
        return google ? box.googleRelay : undefined;
      } catch {
        this.#clearGoogleRelay(box);
        operation.throwIfAborted();
        throw new GatewayError(502, "CDP_OPEN_FAILED", "Chrome did not open the authorization page.");
      }
    });
    if (relay) {
      let claimed = false;
      return { waitForCode: async (signal) => {
        if (claimed) throw new Error("This authorization already has a code recipient.");
        claimed = true;
        return this.#waitForGoogleCode(box, relay, AbortSignal.any([signal, lifetime]));
      } };
    }
  }

  #clearGoogleRelay(box: BrowserBox): void {
    const relay = box.googleRelay;
    box.googleRelay = undefined;
    for (const off of relay?.removeListeners ?? []) off();
  }

  async #waitForGoogleCode(box: BrowserBox, relay: GoogleRelay, signal: AbortSignal): Promise<string> {
    const pending = AbortSignal.any([signal, relay.received.signal]);
    try {
      while (!relay.code) {
        pending.throwIfAborted();
        const tabs = await this.#list(signalWithTimeout(pending, 1500)).catch(() => {
          pending.throwIfAborted();
          return [];
        });
        for (const tab of tabs) if (relay.tabs.has(tab.id)) observeGoogleCallback(relay, tab.url);
        if (!relay.code) await this.#readGoogleCodeFromPage(box, relay, tabs, pending);
        if (!relay.code) await delay(200, undefined, { signal: pending });
      }
    } catch (error) {
      if (!relay.code) throw error;
    } finally {
      if (box.googleRelay === relay) this.#clearGoogleRelay(box);
    }
    signal.throwIfAborted();
    return relay.code!;
  }

  async #readGoogleCodeFromPage(box: BrowserBox, relay: GoogleRelay, tabs: Target[], signal: AbortSignal): Promise<void> {
    const { activeTab, page } = box;
    if (!activeTab || !page || !relay.tabs.has(activeTab) || relay.inspected.has(page)) return;
    const callback = agyCallbackUrl(tabs.find(tab => tab.id === activeTab)?.url);
    if (!callback || ["code", "state", "error"].some(key => callback.searchParams.has(key))) return;
    relay.inspected.add(page);
    const result = await page.send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
      expression: AGY_CODE_FROM_PAGE, awaitPromise: true, returnByValue: true,
    }, signalWithTimeout(signal, 4600)).catch(() => {
      signal.throwIfAborted();
      return undefined;
    });
    const code = result?.result?.value;
    if (box.activeTab === activeTab && box.page === page && typeof code === "string" &&
        code.startsWith("4/") && code.length >= 22 && AUTHORIZATION_CODE.test(code)) {
      receiveGoogleCode(relay, code);
    }
  }

  async readClipboard(profileId: string): Promise<string> {
    const box = this.#require(profileId);
    return this.#queue(box, async () => {
      this.#require(profileId);
      const id = box.activeTab;
      const origin = id && originOf(box.tabs.get(id)?.url ?? "");
      if (!id || !origin || !box.root) throw tabMissing();
      const root = box.root;
      const signal = signalWithTimeout(box.lifetime.signal, 5000);
      const permission = { origin, permission: { name: "clipboard-read" }, setting: "granted" };
      let text: unknown;
      try {
        const page = box.page ?? await this.#activate(box, id, signal);
        await root.send("Browser.setPermission", permission, signal);
        const result = await page.send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
          expression: `location.origin === ${JSON.stringify(origin)} ? navigator.clipboard.readText() : undefined`,
          awaitPromise: true, returnByValue: true,
        }, signal);
        text = result?.result?.value;
      } catch {
        throw new GatewayError(502, "BROWSER_CLIPBOARD_FAILED", "Chrome did not return clipboard text.");
      } finally {
        await root.send("Browser.setPermission", { ...permission, setting: "prompt" }, AbortSignal.timeout(1500)).catch(() => undefined);
      }
      if (typeof text !== "string" || !text || text.includes("\0") || [...text].length > BROWSER_TEXT_LIMIT) {
        throw new GatewayError(409, "BROWSER_CLIPBOARD_TEXT_REQUIRED", "Copy a short text value in the authorization browser first.");
      }
      this.#refresh(box);
      return text;
    });
  }

  async input(input: BrowserInputRequest): Promise<void> {
    const box = this.#require(input.profileId);
    await this.#queue(box, async () => {
      this.#require(input.profileId);
      if (!box.activeTab) throw tabMissing();
      const signal = box.lifetime.signal;
      try {
        const page = box.page ?? await this.#activate(box, box.activeTab, signal);
        await dispatchBrowserInput(page, input, signal);
        box.cast?.refresh();
      } catch {
        throw new GatewayError(502, "BROWSER_INPUT_FAILED", "Chrome did not accept the browser input.");
      }
      if (!signal.aborted) this.#refresh(box);
    });
  }

  async selectTab({ profileId, tabId }: BrowserTabRequest): Promise<void> {
    const box = this.#require(profileId);
    await this.#queue(box, async () => {
      this.#require(profileId);
      await this.#activate(box, tabId, box.lifetime.signal);
      if (!box.lifetime.signal.aborted) this.#refresh(box);
    });
  }

  watch(connect: () => WriteEvent, disconnect: AbortSignal): Promise<void> {
    const box = this.#require();
    if (box.viewer) throw new GatewayError(409, "BROWSER_VIEWER_BUSY", "An authorization viewer is already connected.");
    const cancel = new AbortController();
    const viewer: Viewer = { write: connect(), cancel, seq: 0,
      signal: AbortSignal.any([cancel.signal, disconnect, box.lifetime.signal]) };
    box.viewer = viewer;
    return this.#watch(box, viewer, disconnect);
  }

  async #watch(box: BrowserBox, viewer: Viewer, disconnect: AbortSignal): Promise<void> {
    try {
      await this.#queue(box, async () => {
        if (viewer.signal.aborted) return;
        this.#publishTabs(box);
        if (box.activeTab) await this.#activate(box, box.activeTab, viewer.signal);
      });
      await untilAborted(viewer.signal);
    } catch {
      viewer.cancel.abort("browser_stream_failed");
    }
    await this.#queue(box, async () => {
      await this.#stopCast(box);
      if (box.viewer === viewer) box.viewer = undefined;
    });
    if (!disconnect.aborted) {
      const reason = typeof viewer.signal.reason === "string" ? viewer.signal.reason : "browser_stream_closed";
      const signal = signalWithTimeout(disconnect, 750);
      await viewer.write({ type: "closed", reason }, signal).catch(() => undefined);
    }
  }

  #publishTabs(box: BrowserBox): void {
    const viewer = box.viewer;
    if (!viewer || viewer.signal.aborted) return;
    const event: Tabs = { type: "tabs", tabs: Array.from(box.tabs.values(), (tab) => ({
      id: tab.id, title: tab.title, origin: originOf(tab.url), active: tab.id === box.activeTab,
    })) };
    const encoded = JSON.stringify(event);
    if (encoded === viewer.lastTabs) return;
    viewer.lastTabs = encoded;
    viewer.pendingTabs = event;
    this.#writeTabs(viewer);
  }

  #writeTabs(viewer: Viewer): void {
    if (viewer.writingTabs || viewer.signal.aborted) return;
    viewer.writingTabs = (async () => {
      while (viewer.pendingTabs && !viewer.signal.aborted) {
        const pending = viewer.pendingTabs;
        viewer.pendingTabs = undefined;
        await viewer.write(pending, viewer.signal);
      }
    })().catch(() => viewer.cancel.abort("browser_stream_failed")).finally(() => {
      viewer.writingTabs = undefined;
      if (viewer.pendingTabs) this.#writeTabs(viewer);
    });
  }

  async #startCast(box: BrowserBox): Promise<void> {
    const { viewer, page, activeTab } = box;
    if (box.cast || !viewer || viewer.signal.aborted || !page || !activeTab) return;
    box.cast = await startScreencast(page, viewer.signal, async (dataBase64, signal) => {
      while (viewer.writingTabs) await waitForWrite(viewer.writingTabs, signal);
      signal.throwIfAborted();
      await viewer.write({ type: "frame", tabId: activeTab, seq: ++viewer.seq,
        ...dimensions, format: "jpeg", dataBase64 }, signal);
    }, () => viewer.cancel.abort("browser_stream_failed"));
  }

  async #stopCast(box: BrowserBox): Promise<void> {
    const cast = box.cast;
    box.cast = undefined;
    await cast?.stop();
  }

  async stop(profileId?: string, reason = "browser_stopped"): Promise<void> {
    const box = this.#box;
    if (!box || (profileId !== undefined && box.profileId !== profileId)) return;
    if (box.stopping) return box.stopping;
    box.stopping = Promise.resolve().then(async () => {
      clearTimeout(box.timeout);
      box.lifetime.abort(reason);
      this.#clearGoogleRelay(box);
      await box.opening.catch(() => undefined);
      try {
        await box.queue;
        await this.#stopCast(box);
        box.page?.close();
        box.root?.close();
        await box.handle?.stop();
      } finally {
        if (this.#box === box) this.#box = undefined;
      }
    });
    return box.stopping;
  }
}
