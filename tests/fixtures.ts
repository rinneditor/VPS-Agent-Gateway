import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { BrowserDriver } from "../src/browser/manager.js";
import type { CdpTransport } from "../src/browser/cdp.js";
import type { Command, Executor } from "../src/runners/process.js";

export function makeScratch(): Promise<string> {
  return mkdtemp(join(process.env.VAG_TEST_TMP ?? tmpdir(), "vag-fixture-"));
}

export async function scratch(t: TestContext): Promise<string> {
  const dir = await makeScratch();
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

export async function collect<T>(events: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const event of events) result.push(event);
  return result;
}

export const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aEdcAAAAASUVORK5CYII=",
  "base64",
);

export function withPngMetadata(type: string, data: string): Buffer {
  const contents = Buffer.from(type + data);
  let crc = 0xffffffff;
  for (const byte of contents) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  const chunk = Buffer.alloc(contents.length + 8);
  chunk.writeUInt32BE(contents.length - 4);
  contents.copy(chunk, 4);
  chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, chunk.length - 4);
  return Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]);
}

export function fakeCdp(handler?: (method: string, params: Record<string, unknown>) => unknown) {
  const methods: { method: string; params: Record<string, unknown> }[] = [];
  const listeners = new Map<string, Set<(params: unknown) => void>>();
  const disconnected = deferred();
  const connection = {
    closed: disconnected.promise, methods,
    async send<T>(method: string, params = {} as Record<string, unknown>, signal?: AbortSignal) {
      signal?.throwIfAborted();
      methods.push({ method, params });
      return await handler?.(method, params) as T;
    },
    on(method: string, listener: (params: unknown) => void) {
      const subscribers = listeners.get(method) ?? new Set();
      subscribers.add(listener);
      listeners.set(method, subscribers);
      return () => { subscribers.delete(listener); };
    },
    close() { listeners.clear(); disconnected.resolve(); },
    emit(method: string, params: unknown) {
      for (const listener of listeners.get(method) ?? []) listener(params);
    },
  } satisfies CdpTransport & { methods: typeof methods; emit(method: string, params: unknown): void };
  return connection;
}

export function browserFixture() {
  const state = {
    starts: 0, stops: 0, clipboard: "",
    evaluate: undefined as ((expression: string, id: string) => unknown) | undefined,
  };
  const requests: { url: string; method?: string }[] = [];
  let root = fakeCdp();
  const tabs = new Map<string, { id: string; type: string; title: string; url: string }>();
  const pages = new Map<string, ReturnType<typeof fakeCdp>>();
  function updateTab(id: string, url: string, openerId?: string) {
    const tab = { id, type: "page", title: "", url };
    tabs.set(id, tab);
    root.emit("Target.targetInfoChanged", { targetInfo: { ...tab, targetId: id, openerId } });
  }
  const driver: BrowserDriver = {
    async start() {
      state.starts++;
      root = fakeCdp();
      tabs.clear();
      pages.clear();
      updateTab("first", "about:blank");
      return { async stop() { state.stops++; } };
    },
    async fetch(url, init) {
      init.signal?.throwIfAborted();
      requests.push({ url, method: init.method });
      const path = new URL(url).pathname;
      if (path === "/json/version") {
        return Response.json({ Browser: "Chrome/111.0", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/test" });
      }
      if (path === "/json/list") return Response.json([...tabs.values()]);
      if (path === "/json/new") {
        updateTab("opened", decodeURIComponent(new URL(url).search.slice(1)));
        return Response.json({ id: "opened" });
      }
      return new Response(null);
    },
    async connect(url, signal) {
      signal.throwIfAborted();
      if (url.includes("/devtools/browser/")) return root;
      const id = url.split("/").at(-1)!;
      const page = fakeCdp(async (method, params) => {
        if (method === "Page.navigate" && typeof params.url === "string") updateTab(id, params.url);
        if (method === "Page.getNavigationHistory") return { currentIndex: 1, entries: [{ id: 17 }, { id: 19 }] };
        if (method === "Runtime.evaluate" && String(params.expression).includes("navigator.clipboard.readText()")) {
          return { result: { value: state.clipboard } };
        }
        if (method === "Runtime.evaluate" && state.evaluate) {
          return { result: { value: await state.evaluate(String(params.expression), id) } };
        }
        return {};
      });
      pages.set(id, page);
      return page;
    },
  };
  return { driver, state, requests, get root() { return root; }, pages, tabs, updateTab };
}

export function mockExecutor(handler: (command: Command) => Promise<number> | number): Executor {
  return (command) => {
    const done = Promise.resolve().then(async () => {
      command.signal?.throwIfAborted();
      const code = await handler(command);
      return { code, signal: null };
    });
    return { done, async stop() { await done.catch(() => undefined); } };
  };
}

export function pushEvents(command: Command, events: object[]): void {
  const output = events.map((event) => JSON.stringify(event)).join("\n");
  command.onOutput?.("stdout", output.slice(0, 17));
  command.onOutput?.("stdout", output.slice(17));
}
