import assert from "node:assert/strict";
import { lstat, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { setTimeout as delay } from "node:timers/promises";
import { BrowserManager } from "../src/browser/manager.js";
import { ensureDisplayAvailable } from "../src/browser/native.js";
import { ProfileStore } from "../src/security/profiles.js";
import { antigravityRunner } from "../src/runners/antigravity.js";
import { claudeRunner } from "../src/runners/claude-code.js";
import type { Exit } from "../src/runners/process.js";
import { BROWSER_HEIGHT, BROWSER_WIDTH } from "../src/sdk/protocol.js";
import type { BrowserStreamEvent, LoginStreamEvent } from "../src/sdk/protocol.js";
import { startScreencast } from "../src/browser/screencast.js";
import { browserFixture, deferred, fakeCdp, mockExecutor, scratch } from "./fixtures.js";

async function eventually(check: () => boolean): Promise<void> {
  const deadline = performance.now() + 2000;
  while (!check()) {
    assert.ok(performance.now() < deadline, "Timed out waiting for the browser fixture.");
    await delay(10);
  }
}

test("stale X10 recovery unlinks an owned lock only when its PID and both listeners are gone", async (t) => {
  const root = await scratch(t);
  const lockPath = join(root, ".X10-lock");
  const socketPath = join(root, "X10");
  const signal = AbortSignal.timeout(3000);
  await writeFile(lockPath, "     5231\n");
  const uid = (await lstat(lockPath)).uid;
  let pid = 0;
  const options = {
    lockPath, socketPath, uid, isPidDead(value: number) { pid = value; return true; },
    async socketListening() { return false; }, async portAvailable() { return true; },
  };
  await ensureDisplayAvailable(signal, options);
  assert.equal(pid, 5231);
  await assert.rejects(lstat(lockPath), { code: "ENOENT" });

  await writeFile(lockPath, "5231\n");
  const busy = { status: 409, code: "BROWSER_PORT_BUSY" };
  for (const override of [
    { isPidDead: () => false }, { uid: uid + 1 },
    { socketListening: async () => true }, { socketListening: async () => undefined },
    { portAvailable: async () => false },
  ]) {
    await assert.rejects(ensureDisplayAvailable(signal, { ...options, ...override }), busy);
    assert.equal(await readFile(lockPath, "utf8"), "5231\n");
  }
  await writeFile(lockPath, "-5231\n");
  await assert.rejects(ensureDisplayAvailable(signal, options), busy);
});

test("X10 recovery refuses a symlink lock and a socket without a verifiable owner", async (t) => {
  const root = await scratch(t);
  const lockPath = join(root, ".X10-lock");
  const socketPath = join(root, "X10");
  const marker = join(root, "other");
  await writeFile(marker, "5231\n");
  if (process.platform === "win32") {
    const directory = join(root, "other-directory");
    await mkdir(directory);
    await symlink(directory, lockPath, "junction");
  } else await symlink(marker, lockPath, "file");
  const options = { lockPath, socketPath, uid: (await lstat(marker)).uid, isPidDead: () => true,
    async socketListening() { return false; }, async portAvailable() { return true; } };
  const signal = AbortSignal.timeout(3000);
  await assert.rejects(ensureDisplayAvailable(signal, options), { status: 409, code: "BROWSER_PORT_BUSY" });
  assert.ok((await lstat(lockPath)).isSymbolicLink());
  assert.equal(await readFile(marker, "utf8"), "5231\n");
  await writeFile(socketPath, "unverified display entry");
  await assert.rejects(ensureDisplayAvailable(signal, { ...options, lockPath: join(root, "missing") }),
    { status: 409, code: "BROWSER_PORT_BUSY" });
  assert.equal(await readFile(socketPath, "utf8"), "unverified display entry");
});

test("one authorization box reserves the display during start and reuses only its own profile", async (t) => {
  const store = await ProfileStore.open(await scratch(t));
  await store.create("a", "claude-code");
  await store.create("b", "codex");
  const [a, b] = await Promise.all([store.get("a"), store.get("b")]);
  const fake = browserFixture();
  const release = deferred();
  const browser = new BrowserManager({ ...fake.driver, async start(...args) {
    await release.promise;
    return fake.driver.start(...args);
  } });
  t.after(() => browser.stop());
  const first = browser.start(a, 3);
  assert.deepEqual(browser.status(), { status: "starting", profileId: "a" });
  await assert.rejects(browser.start(b), { status: 409 });
  const reuse = browser.start(a, 6);
  release.resolve();
  const [original, reused] = await Promise.all([first, reuse]);
  assert.equal(fake.state.starts, 1);
  assert.deepEqual(original, { status: "running", profileId: "a", width: BROWSER_WIDTH, height: BROWSER_HEIGHT,
    expiresAt: original.expiresAt });
  assert.ok(reused.expiresAt > original.expiresAt);
  assert.deepEqual(browser.status(), reused);
  await assert.rejects(browser.start(b), { status: 409 });
  await Promise.all([browser.stop(), browser.stop()]);
  assert.equal(fake.state.stops, 1);
  const next = await browser.start(b);
  assert.equal(next.profileId, "b");
  await browser.stop();
});

test("OAuth reuses the blank tab and opens a new one only when all tabs are occupied", async (t) => {
  const store = await ProfileStore.open(await scratch(t));
  await store.create("a", "codex");
  const fake = browserFixture();
  const opened: { url: string; method?: string; redirect?: RequestRedirect }[] = [];
  const rejectedPut = new Response("Method not allowed", { status: 405 });
  const newTab = Response.json({ id: "tab-one" });
  const failedActivation = new Response("Target disappeared", { status: 404 });
  const browser = new BrowserManager({ ...fake.driver, async fetch(url, init) {
    if (url.endsWith("/json/version") || url.endsWith("/json/list")) return fake.driver.fetch(url, init);
    opened.push({ url, method: init.method, redirect: init.redirect });
    if (url.includes("/json/activate/")) return failedActivation;
    return init.method === "PUT" ? rejectedPut : newTab;
  } });
  t.after(() => browser.stop());
  await browser.start(await store.get("a"));
  const first = "https://auth.example.test/authorize?state=first";
  await browser.openUrlViaCdp(first);
  assert.deepEqual(opened, []);
  assert.deepEqual(fake.pages.get("first")?.methods.slice(-2), [
    { method: "Page.navigate", params: { url: first } }, { method: "Page.bringToFront", params: {} },
  ]);
  const oauth = "https://auth.example.test/authorize?state=a/b";
  const target = "http://127.0.0.1:9222/json/new?" + encodeURIComponent(oauth);
  await browser.openUrlViaCdp(oauth);
  assert.deepEqual(opened, [{ url: target, method: "PUT", redirect: "error" },
    { url: target, method: "GET", redirect: "error" },
    { url: "http://127.0.0.1:9222/json/activate/tab-one", method: "GET", redirect: "error" }]);
  assert.ok(rejectedPut.bodyUsed && newTab.bodyUsed && failedActivation.bodyUsed);
  assert.equal(fake.pages.get("tab-one")?.methods.at(-1)?.method, "Page.bringToFront");
  await assert.rejects(browser.openUrlViaCdp("http://auth.example.test"), { status: 403 });
  await assert.rejects(browser.openUrlViaCdp("https://user:pass@auth.example.test"), { status: 403 });
});

test("screencast waits for frame delivery, skips duplicates and stops when the only viewer disconnects", async (t) => {
  const store = await ProfileStore.open(await scratch(t));
  await store.create("a", "codex");
  const fake = browserFixture();
  const browser = new BrowserManager(fake.driver);
  const release = deferred();
  const disconnect = new AbortController();
  t.after(async () => { release.resolve(); disconnect.abort(); await browser.stop(); });
  await browser.start(await store.get("a"));
  assert.equal(fake.pages.size, 0);
  const events: BrowserStreamEvent[] = [];
  const watched = browser.watch(() => async (event) => {
    events.push(event);
    if (event.type === "frame") await release.promise;
  }, disconnect.signal);
  assert.throws(() => browser.watch(() => async () => {}, disconnect.signal), { code: "BROWSER_VIEWER_BUSY" });
  await eventually(() => fake.pages.get("first")?.methods.some(({ method }) => method === "Page.startScreencast") === true);
  const page = fake.pages.get("first")!;
  const acks = () => page.methods.filter(({ method }) => method === "Page.screencastFrameAck");
  const frame = { sessionId: 9, data: "Zml4dHVyZQ==" };
  page.emit("Page.screencastFrame", frame);
  await eventually(() => events.length === 2);
  await delay(120);
  assert.deepEqual(acks(), []);
  page.emit("Page.screencastFrame", frame);
  release.resolve();
  await eventually(() => acks().length === 2);
  assert.deepEqual(events, [
    { type: "tabs", tabs: [{ id: "first", title: "", origin: "", active: true }] },
    { type: "frame", width: BROWSER_WIDTH, height: BROWSER_HEIGHT, tabId: "first", seq: 1, format: "jpeg",
      dataBase64: frame.data },
  ]);
  disconnect.abort();
  await watched;
  assert.equal(page.methods.at(-1)?.method, "Page.stopScreencast");
  const reattached = browser.watch(() => async (event) => { events.push(event); }, new AbortController().signal);
  await eventually(() => page.methods.at(-1)?.method === "Page.startScreencast");
  await browser.stop();
  await reattached;
  assert.deepEqual(events.at(-1), { type: "closed", reason: "browser_stopped" });
});

test("HTTPS popups follow the active tab, and manual selection switches input and screencast", async (t) => {
  const store = await ProfileStore.open(await scratch(t));
  await store.create("a", "codex");
  const fake = browserFixture();
  const browser = new BrowserManager(fake.driver);
  t.after(() => browser.stop());
  await browser.start(await store.get("a"));
  const events: BrowserStreamEvent[] = [];
  const watched = browser.watch(() => async (event) => { events.push(event); }, new AbortController().signal);
  const active = () => events.findLast((item) => item.type === "tabs")?.tabs.find((item) => item.active);
  await eventually(() => active()?.id === "first");
  fake.updateTab("popup", "about:blank", "first");
  assert.equal(active()?.id, "first");
  fake.updateTab("popup", "https://auth.example.test/popup?code=unsent", "first");
  await eventually(() => active()?.id === "popup");
  assert.equal(active()?.origin, "https://auth.example.test");
  assert.ok(!JSON.stringify(events).includes("code=unsent"));
  assert.equal(fake.pages.get("first")?.methods.at(-1)?.method, "Page.stopScreencast");
  await browser.input({ profileId: "a", type: "refresh" });
  assert.equal(fake.pages.get("popup")?.methods.at(-1)?.method, "Page.reload");
  await browser.selectTab({ profileId: "a", tabId: "first" });
  await eventually(() => active()?.id === "first");
  assert.equal(fake.pages.get("popup")?.methods.at(-1)?.method, "Page.stopScreencast");
  await assert.rejects(browser.selectTab({ profileId: "a", tabId: "missing" }), { code: "BROWSER_TAB_NOT_FOUND" });
  await browser.stop();
  await watched;
});

test("a viewer of a settled tab receives its current image even when the compositor is quiet", async (t) => {
  const image = "Zml4dHVyZQ==";
  let screenshot = image;
  const page = fakeCdp((method) => method === "Page.captureScreenshot" ? { data: screenshot } : {});
  const delivered: string[] = [];
  const viewer = new AbortController();
  const cast = await startScreencast(page, viewer.signal, async (data) => { delivered.push(data); },
    () => viewer.abort(), 1);
  t.after(cast.stop);
  await eventually(() => delivered.length === 1);
  assert.deepEqual(delivered, [image]);
  assert.deepEqual(page.methods.map(({ method }) => method), ["Page.startScreencast", "Page.captureScreenshot"]);
  page.emit("Page.screencastFrame", { data: image, sessionId: 2 });
  await eventually(() => page.methods.at(-1)?.method === "Page.screencastFrameAck");
  assert.deepEqual(delivered, [image]);
  screenshot = "Y2hhbmdlZA==";
  cast.refresh();
  await eventually(() => delivered.length === 2);
  assert.deepEqual(delivered, [image, screenshot]);
  assert.equal(viewer.signal.aborted, false);
});

test("startup failure rolls back and idle expiry destroys a running box", async (t) => {
  const store = await ProfileStore.open(await scratch(t));
  await store.create("a", "codex");
  const a = await store.get("a");
  const fake = browserFixture();
  const failed = new BrowserManager({ ...fake.driver, async fetch() { return new Response(null, { status: 503 }); } }, 40);
  await assert.rejects(failed.start(a), { code: "BROWSER_START_FAILED" });
  assert.equal(fake.state.stops, 1);
  assert.deepEqual(failed.status(), { status: "stopped" });
  const browser = new BrowserManager(fake.driver);
  await browser.start(a, 1);
  const signal = browser.signalFor("a");
  await delay(1100);
  assert.equal(signal.aborted, true);
  assert.deepEqual(browser.status(), { status: "stopped" });
  assert.equal(fake.state.stops, 2);
});

test("PTY login scans split ANSI output and confirms authentication without sharing the OAuth URL", async (t) => {
  const store = await ProfileStore.open(await scratch(t));
  await store.create("a", "claude-code");
  const a = await store.get("a");
  const opened = deferred();
  const events: LoginStreamEvent[] = [];
  const oauth = "https://auth.example.test/auth?code=synthetic";
  const claude = claudeRunner({ probeHome: store.home, execute: mockExecutor(async (command) => {
    assert.equal(command.env.HOME, a.home);
    if (command.bin === "script") {
      assert.deepEqual(command.args, ["-qefc", "claude auth login", "/dev/null"]);
      command.onOutput?.("stderr", "\x1b[31mOpen https://auth.exa");
      command.onOutput?.("stderr", "mple.test/auth?code=synthetic\x1b[0m\r\n");
      await opened.promise;
    } else {
      assert.deepEqual(command.args, ["auth", "status", "--json"]);
      command.onOutput?.("stdout", '{"loggedIn":true,"email":"alice@example.test"}');
    }
    return 0;
  }) });
  const result = await claude.startLogin(a, {
    mode: "remote-browser",
    signal: new AbortController().signal,
    emit: (event) => events.push(event),
    async openUrlViaCdp(url) {
      opened.resolve();
      assert.equal(url, oauth);
    },
  });
  assert.deepEqual(events.map((event) => event.type), ["waiting", "browser_opened"]);
  assert.equal(result.status, "authenticated");
  assert.equal(result.accountHint, "a***");
  assert.equal(JSON.stringify(events).includes(oauth), false);
});

test("AGY relays a Google callback only from the opened tab with matching OAuth state", { timeout: 4000 }, async (t) => {
  const store = await ProfileStore.open(await scratch(t));
  await store.create("agy-test", "antigravity");
  const profile = await store.get("agy-test");
  const fake = browserFixture();
  let polls = 0;
  const callback = "https://antigravity.google/oauth-callback?";
  const browser = new BrowserManager({ ...fake.driver, async fetch(url, init) {
    if (url.endsWith("/json/list") && fake.tabs.get("first")?.url !== "about:blank") {
      if (++polls === 1) return Response.json([
        { id: "other-tab", type: "page", url: callback + "code=wrong-tab&state=example-state" },
        { id: "first", type: "page", url: callback + "code=wrong-state&state=other" },
      ]);
      return Response.json([{ id: "first", type: "page", url: callback + "code=4%2Fexample-code&state=example-state" }]);
    }
    return fake.driver.fetch(url, init);
  } });
  await browser.start(profile);
  t.after(() => browser.stop());
  const input: string[] = [];
  const events: LoginStreamEvent[] = [];
  const authUrl = "https://accounts.google.com/o/oauth2/auth?state=example-state&redirect_uri=" +
    encodeURIComponent("https://antigravity.google/oauth-callback");
  const agent = antigravityRunner({ probeHome: store.home, execute(command) {
    assert.equal(command.env.GEMINI_FORCE_FILE_STORAGE, "true");
    assert.equal(command.env.HOME, profile.home);
    if (command.bin === "script") {
      assert.deepEqual(command.args, ["-qefc", "agy acp --login", "/dev/null"]);
      let finish!: (result: Exit) => void;
      const done = new Promise<Exit>((resolve) => { finish = resolve; });
      command.signal?.addEventListener("abort", () => finish({ code: null, signal: "SIGTERM" }), { once: true });
      queueMicrotask(() => command.onOutput?.("stderr", "Open " + authUrl + "\n"));
      return { done, async stop() { await done; }, async writeInput(code) {
        input.push(code);
        finish({ code: 0, signal: null });
      } };
    }
    return mockExecutor(() => {
      assert.deepEqual(command.args, ["usage", "--json"]);
      command.onOutput?.("stdout", '{"authenticated":true}');
      return 0;
    })(command);
  } });
  const auth = await agent.startLogin(profile, { mode: "remote-browser", signal: browser.signalFor(profile.id),
    openUrlViaCdp: (url, signal) => browser.openUrlViaCdp(url, signal),
    emit: (event) => events.push(event),
  });
  assert.equal(auth.status, "authenticated");
  assert.equal(fake.tabs.size, 1);
  assert.equal(fake.tabs.get("first")?.url, authUrl);
  assert.equal(fake.pages.get("first")?.methods.some(({ method }) => method === "Runtime.evaluate"), false);
  assert.equal(polls, 2);
  assert.deepEqual(input, ["4/example-code\n"]);
  assert.deepEqual(events.map((event) => event.type), ["waiting", "browser_opened"]);
  assert.equal(JSON.stringify(events).includes("example-code"), false);
});

test("AGY reads the full displayed code only from an active callback tab belonging to the login", async (t) => {
  const store = await ProfileStore.open(await scratch(t));
  await store.create("agy-visible", "antigravity");
  const fake = browserFixture();
  const browser = new BrowserManager(fake.driver);
  const profile = await store.get("agy-visible");
  await browser.start(profile);
  t.after(() => browser.stop());
  const callback = "https://antigravity.google/oauth-callback";
  const login = "https://accounts.google.com/o/oauth2/auth?state=fixture&redirect_uri=" + encodeURIComponent(callback);
  const prefix = "4/fixture-code-part-with-prefix+";
  const suffix = "remaining-characters==";
  const calls: string[] = [];
  let script = "";
  fake.state.evaluate = (expression, id) => {
    calls.push(id);
    script = expression;
    const elements = [
      { innerText: prefix + "\n  " + suffix },
      { innerText: prefix },
      { readOnly: true, value: "4/hidden-fixture-value-not-visible", hidden: true },
    ].map(element => ({ ...element, querySelector: () => null, getClientRects: () => "hidden" in element ? [] : [{}] }));
    return runInNewContext(expression, {
      location: new URL(fake.tabs.get(id)!.url), URLSearchParams, setTimeout, getComputedStyle: () => ({ visibility: "visible" }),
      document: { querySelectorAll: () => elements, body: { innerText: "" } },
    });
  };
  const relay = await browser.openUrlViaCdp(login);
  assert.ok(relay);
  const signal = AbortSignal.timeout(4500);
  const ready = relay.waitForCode(signal);
  void ready.catch(() => undefined);
  await delay(250, undefined, { signal });
  assert.deepEqual(calls, []);

  fake.updateTab("unrelated", callback);
  await browser.selectTab({ profileId: profile.id, tabId: "unrelated" });
  await delay(250, undefined, { signal });
  assert.deepEqual(calls, []);

  fake.updateTab("popup", callback + "?code=invalid&state=wrong", "first");
  await browser.selectTab({ profileId: profile.id, tabId: "popup" });
  await delay(250, undefined, { signal });
  assert.deepEqual(calls, []);

  fake.updateTab("popup", callback + "-other");
  await delay(250, undefined, { signal });
  assert.deepEqual(calls, []);

  fake.updateTab("popup", callback);
  assert.equal(await ready, prefix + suffix);
  assert.deepEqual(calls, ["popup"]);
  await assert.rejects(relay.waitForCode(signal), /already has a code recipient/);

  // A navigation can commit after the server checked the tab URL.
  const context = {
    location: new URL(login), URLSearchParams,
    get document() { throw new Error("Login page DOM was accessed."); },
  };
  assert.equal(await runInNewContext(script, context), undefined);
});

test("AGY reports a browser navigation failure even when the auth poll is cancelled first", async (t) => {
  const store = await ProfileStore.open(await scratch(t));
  await store.create("navigation-test", "antigravity");
  const profile = await store.get("navigation-test");
  const agent = antigravityRunner({ probeHome: store.home, execute(command) {
    assert.equal(command.bin, "script");
    const exit = deferred();
    queueMicrotask(() => command.onOutput?.("stdout", "Open https://auth.example.test/authorize?state=synthetic\n"));
    return { done: exit.promise.then(() => ({ code: 1, signal: null })), async stop() { exit.resolve(); } };
  } });
  await assert.rejects(agent.startLogin(profile, {
    mode: "remote-browser",
    signal: new AbortController().signal,
    emit() {},
    async openUrlViaCdp() { throw new Error("synthetic browser transport failure"); },
  }), { code: "CDP_OPEN_FAILED", message: "The authorization page could not be opened." });
});
