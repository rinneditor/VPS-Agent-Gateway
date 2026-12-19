import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { VagClient, VagClientError } from "../src/sdk/client.js";
import { ProfileStore } from "../src/security/profiles.js";
import { BROWSER_HEIGHT, BROWSER_WIDTH, RDP_PORT } from "../src/sdk/protocol.js";
import type { CliId, DesktopStatus, RunStreamEvent } from "../src/sdk/protocol.js";
import { createRunners } from "../src/runners/index.js";
import type { Command, Executor } from "../src/runners/process.js";
import { spawnManaged } from "../src/runners/process.js";
import { startGateway } from "../src/server/server.js";
import type { GatewayOptions } from "../src/server/server.js";
import { browserFixture, collect, deferred, makeScratch, mockExecutor, png, pushEvents, withPngMetadata } from "./fixtures.js";

const TOKEN = "gateway-local-test-token";
const authHeaders = { Authorization: "Bearer " + TOKEN };

async function gatewayFixture(t: TestContext, options: Partial<GatewayOptions> = {}, execute?: Executor) {
  const home = options.home ?? await makeScratch();
  let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
  t.after(async () => {
    await gateway?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  });
  const browser = browserFixture();
  const runners = createRunners({ probeHome: home, execute: execute ?? mockExecutor(() => 0) });
  gateway = await startGateway({ home, token: TOKEN, host: "127.0.0.1", port: 0,
    browserDriver: browser.driver, runners, ...options });
  const url = "http://127.0.0.1:" + gateway.address.port;
  return { gateway, url, browser, client: new VagClient({ baseUrl: url, token: TOKEN }) };
}

test("rejects a public binding before creating storage", async () => {
  await assert.rejects(startGateway({ host: "0.0.0.0", token: TOKEN }), { code: "LOOPBACK_REQUIRED" });
});

test("gateway info exposes the optional RDP status without changing the browser or runner contract", async (t) => {
  const base = { protocol: "rdp", listenHost: "127.0.0.1", port: RDP_PORT } as const;
  let desktop: DesktopStatus = { ...base, installed: false, ready: false, status: "unconfigured" };
  const { client } = await gatewayFixture(t, { probeDesktop: async (signal) => {
    assert.ok(signal);
    return desktop;
  } });
  const initial = await client.info();
  assert.deepEqual(initial.desktop, desktop);
  assert.equal(initial.browser.status, "stopped");
  assert.deepEqual(initial.profiles, []);
  assert.equal(initial.runners.length, 3);
  desktop = { ...base, installed: true, ready: false, status: "degraded", detail: "TLS handshake failed" };
  assert.deepEqual((await client.info()).desktop, desktop);
  desktop = { ...base, installed: true, ready: true, status: "ready", username: "linux-user",
    certificateFingerprint: "ab".repeat(32) };
  assert.deepEqual((await client.info()).desktop, desktop);
});

test("gateway startup sweeps abandoned temp directories before serving requests", async (t) => {
  const home = await makeScratch();
  const store = await ProfileStore.open(home);
  await store.create("sweep", "codex");
  const profile = await store.get("sweep");
  for (const name of ["run-interrupted", "browser-interrupted", "unrelated"]) await mkdir(join(profile.tmp, name));
  const { client } = await gatewayFixture(t, { home });
  assert.deepEqual((await client.info()).profiles, ["sweep"]);
  assert.deepEqual(await readdir(profile.tmp), ["unrelated"]);
  await mkdir(join(profile.tmp, "run-live"));
  await client.listProfiles();
  assert.deepEqual((await readdir(profile.tmp)).sort(), ["run-live", "unrelated"]);
});

test("HTTP auth is mandatory and forwarded headers cannot reset the brute-force limit", async (t) => {
  const { url } = await gatewayFixture(t);
  const expired = new VagClient({ baseUrl: url, token: "bad" });
  await assert.rejects(expired.info(), { status: 401, code: "UNAUTHORIZED" });
  for (let i = 1; i < 5; i++) {
    const response = await fetch(url + "/v1/info", { headers: {
      Authorization: "Bearer bad", "X-Forwarded-For": "10.0.0." + i,
    } });
    assert.equal(response.status, i === 4 ? 429 : 401);
    if (i === 4) assert.match(response.headers.get("Retry-After") ?? "", /^\d+$/);
    assert.equal((await response.json()).error.code, i === 4 ? "AUTH_RATE_LIMIT" : "UNAUTHORIZED");
  }
});

function chunkedPost(url: string, size: number) {
  return new Promise<{ status?: number; text: string }>((resolve, reject) => {
    const req = request(url, { method: "POST", headers: {
      ...authHeaders, "Content-Type": "application/json",
    } }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; });
      res.once("end", () => resolve({ status: res.statusCode, text }));
      res.once("error", reject);
    });
    req.once("error", reject);
    req.write(Buffer.alloc(size, 0x61));
    req.end();
  });
}

test("HTTP enforces body bytes for both declared and chunked requests, plus decoded image bytes", async (t) => {
  const { url, client } = await gatewayFixture(t, { guard: { maxBodyBytes: 1024, maxImageBytes: 32 } });
  const declared = await fetch(url + "/v1/runs", { method: "POST", headers: {
    ...authHeaders, "Content-Type": "application/json",
  }, body: JSON.stringify({ message: "a".repeat(2048) }) });
  assert.equal(declared.status, 413);
  assert.equal((await declared.json()).error.code, "BODY_TOO_LARGE");
  const chunked = await chunkedPost(url + "/v1/runs", 2048);
  assert.equal(chunked.status, 413);
  assert.equal(JSON.parse(chunked.text).error.code, "BODY_TOO_LARGE");
  await assert.rejects(collect(client.run({ profileId: "a", message: "hi",
    images: [{ mediaType: "image/png", dataBase64: png.toString("base64") }] })), {
    status: 413, code: "IMAGE_TOO_LARGE",
  });
});

test("client completes profile, native PTY login, sanitized SSE run, workspace listing and delete over HTTP", async (t) => {
  const log: string[] = [];
  const seen: Command[] = [];
  let signedIn = false;
  const execute = mockExecutor((command) => {
    seen.push(command);
    if (command.args.includes("--version")) {
      command.onOutput?.("stdout", "0.1.0");
    } else if (command.bin === "script") {
      command.onOutput?.("stdout", "Open https://auth.example.test/authorize?code=fake\n");
      signedIn = true;
    } else if (command.args.includes("auth")) {
      command.onOutput?.("stdout", signedIn ? '{"loggedIn":true,"email":"alice@example.test"}' : '{"loggedIn":false}');
    } else {
      const input = JSON.parse(command.input ?? "{}");
      assert.equal(input.message.content[0].text, "Open /workspace/[redacted]");
      assert.equal(input.message.content[1].source.data, png.toString("base64"));
      pushEvents(command, [
        { type: "system", subtype: "init", session_id: "fixture-thread" },
        { type: "assistant", message: { content: [{ type: "text", text: "你好" }] } },
        { type: "result", usage: { input_tokens: 3, output_tokens: 1 } },
      ]);
    }
    return 0;
  });
  const { gateway, browser, client, url } = await gatewayFixture(t, {
    log: (line) => log.push(line), guard: { minRunIntervalMs: 0 },
  }, execute);
  const info = await client.info();
  assert.equal(info.protocolVersion, "1.0");
  assert.equal(info.runners.length, 3);
  assert.ok(info.runners.every((item) => item.available));
  assert.deepEqual(info.profiles, []);
  await mkdir(join(gateway.profiles.workspacesRoot, "demo"));
  assert.deepEqual(await client.workspaces(), { workspaces: ["demo"] });
  assert.equal((await client.createProfile("e2e", "claude-code")).cli, "claude-code");
  assert.equal((await client.authStatus("e2e")).status, "unauthenticated");
  await assert.rejects(collect(client.login("e2e")), { status: 409, code: "BROWSER_REQUIRED" });
  const box = await client.startBrowser({ profileId: "e2e" });
  assert.deepEqual(box, { status: "running", profileId: "e2e", width: BROWSER_WIDTH, height: BROWSER_HEIGHT,
    expiresAt: box.expiresAt });
  assert.deepEqual((await client.info()).browser, box);
  assert.deepEqual(await client.stopBrowser(undefined, "other"), { status: "stopped" });
  assert.deepEqual((await client.info()).browser, box);
  const login = await collect(client.login("e2e", AbortSignal.timeout(4000)));
  assert.deepEqual(login.map((event) => event.type), ["waiting", "browser_opened", "succeeded"]);
  assert.equal((await client.authStatus("e2e")).accountHint, "a***");
  await assert.rejects(client.submitLoginCallback("e2e", { code: "already-closed" }),
    { status: 409, code: "LOGIN_NOT_ACTIVE" });
  assert.ok(browser.pages.get("first")?.methods.some(({ method }) => method === "Page.navigate"));
  assert.ok(!browser.requests.some(({ url }) => url.includes("/json/new?")));
  assert.equal(browser.state.stops, 1);
  assert.deepEqual(await client.stopBrowser(), { status: "stopped" });
  assert.equal(browser.state.stops, 1);

  const response = await fetch(url + "/v1/runs", { method: "POST", headers: {
    ...authHeaders, "Content-Type": "application/json", "X-Forwarded-For": "private-forwarded-marker",
    "User-Agent": "private-user-agent-marker", "Origin": "https://private-origin.test",
  }, body: JSON.stringify({
    profileId: "e2e", message: "Open F:\\Users\\alice\\test",
    images: [{ mediaType: "image/png", dataBase64: withPngMetadata("eXIf", "private-metadata").toString("base64") }],
  }) });
  assert.equal(response.headers.get("content-type"), "text/event-stream; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "no-cache, no-transform");
  assert.equal(response.headers.get("x-accel-buffering"), "no");
  assert.match(await response.text(), /event: completed/);
  const events = await collect(client.run({ profileId: "e2e", message: "Open /Users/bob/work",
    images: [{ mediaType: "image/png", dataBase64: png.toString("base64") }] }));
  assert.deepEqual(events.map((event) => event.type), ["started", "text_delta", "usage", "completed"]);
  assert.deepEqual(events[1], { type: "text_delta", delta: "你好" });
  assert.equal(events[0]?.type === "started" && events[0].sessionId, "fixture-thread");
  assert.equal(events.at(-1)?.type, "completed");
  const footprint = JSON.stringify([seen, log]);
  for (const privateMarker of ["private-forwarded-marker", "private-user-agent-marker", "private-origin", "private-metadata"]) {
    assert.ok(!footprint.includes(privateMarker));
  }
  assert.deepEqual(await client.deleteProfile("e2e"), { status: "deleted", profileId: "e2e" });
  await assert.rejects(client.authStatus("e2e"), { status: 404 });
});

test("client-proxy login relays one locked loopback callback while preserving the original query", async (t) => {
  const logs: string[] = [];
  const finished = deferred();
  const reached = deferred();
  const respond = deferred();
  const calls: { url?: string; host?: string; method?: string }[] = [];
  const callback = createServer(async (req, res) => {
    calls.push({ url: req.url, host: req.headers.host, method: req.method });
    reached.resolve();
    await respond.promise;
    res.writeHead(302, { Location: "/should-not-follow" });
    res.end("Example CLI callback");
  });
  await new Promise<void>((resolve) => callback.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    respond.resolve();
    callback.closeAllConnections();
    return new Promise<void>((resolve) => callback.close(() => resolve()));
  });
  const { port } = callback.address() as AddressInfo;
  const redirect = "http://localhost:" + port + "/auth/callback";
  const authUrl = "https://auth.example.test/authorize?redirect_uri=" + encodeURIComponent(redirect) + "&state=first-state";
  const { browser, client, url } = await gatewayFixture(t, { log: (line) => logs.push(line) }, (command) => {
    if (command.bin === "script") {
      assert.deepEqual(command.args, ["-qefc", "codex -c cli_auth_credentials_store=file login", "/dev/null"]);
      queueMicrotask(() => {
        command.onOutput?.("stdout", "Help https://support.example.test/login\nOpen " + authUrl.slice(0, 35));
        command.onOutput?.("stdout", authUrl.slice(35) + "\n");
      });
      return { done: finished.promise.then(() => ({ code: 0, signal: null })),
        async stop() { finished.resolve(); } };
    }
    return mockExecutor(() => { command.onOutput?.("stdout", "Logged in using ChatGPT\n"); return 0; })(command);
  });
  const signal = AbortSignal.timeout(7000);
  await client.createProfile("loop", "codex", signal);
  await client.createProfile("other", "claude-code", signal);
  await assert.rejects(client.submitLoginCallback("loop", { callbackUrl: redirect }, signal),
    { status: 409, code: "LOGIN_NOT_ACTIVE" });
  await assert.rejects(collect(client.login("loop", { mode: "remote-browser" }, signal)),
    { status: 409, code: "BROWSER_REQUIRED" });
  const invalidMode = await fetch(url + "/v1/profiles/loop/login", { method: "POST", headers: {
    ...authHeaders, "Content-Type": "application/json",
  }, body: '{"mode":"unknown"}', signal });
  assert.equal(invalidMode.status, 400);
  await invalidMode.body?.cancel();

  const stream = client.login("loop", { mode: "client-proxy" }, signal)[Symbol.asyncIterator]();
  assert.deepEqual((await stream.next()).value, { type: "waiting", profileId: "loop" });
  assert.deepEqual((await stream.next()).value,
    { type: "auth_url", profileId: "loop", url: authUrl, callback: { kind: "loopback", port, path: "/auth/callback" } });
  assert.equal(browser.state.starts, 0);
  assert.deepEqual((await client.info(signal)).browser, { status: "stopped" });
  await assert.rejects(client.logout("loop", undefined, signal), { status: 409, code: "PROFILE_BUSY" });
  await assert.rejects(collect(client.login("loop", { mode: "client-proxy" }, signal)),
    { status: 409, code: "PROFILE_BUSY" });

  const query = "?code=fixture%2B%2Fcode&state=first-state&optional=a%20b";
  for (const invalid of [
    "https://localhost:" + port + "/auth/callback" + query,
    "http://example.test:" + port + "/auth/callback" + query,
    "http://127.1:" + port + "/auth/callback" + query,
    "http://localhost:8000/auth/callback" + query,
    "http://localhost:9222/auth/callback" + query,
    "http://localhost:" + port + "/different" + query,
    "http://localhost:" + port + "/extra/../auth/callback" + query,
    "http://someone@localhost:" + port + "/auth/callback" + query,
    redirect + "?code=fixture&state=wrong",
    redirect + "?code=fixture",
    redirect + query + "&state=first-state",
    redirect + query + "#fragment",
  ]) {
    await assert.rejects(client.submitLoginCallback("loop", { callbackUrl: invalid }, signal),
      { status: 400, code: "INVALID_LOGIN_CALLBACK" });
  }
  await assert.rejects(client.submitLoginCallback("loop", { code: "wrong-format", state: "first-state" }, signal),
    { status: 400, code: "INVALID_LOGIN_CALLBACK" });
  await assert.rejects(client.submitLoginCallback("other", { callbackUrl: redirect + query }, signal),
    { status: 409, code: "LOGIN_NOT_ACTIVE" });
  const unauthorized = await fetch(url + "/v1/profiles/loop/login/callback", { method: "POST", signal });
  assert.equal(unauthorized.status, 401);
  await unauthorized.body?.cancel();
  assert.deepEqual(calls, []);

  const sent = client.submitLoginCallback("loop", { callbackUrl: redirect + query }, signal);
  void sent.catch(() => undefined);
  await Promise.race([reached.promise, delay(2500, undefined, { signal, ref: false }).then(() => {
    throw new Error("The loopback recipient was not called.");
  })]);
  await assert.rejects(client.submitLoginCallback("loop", { callbackUrl: redirect + query }, signal),
    { status: 409, code: "LOGIN_CALLBACK_USED" });
  respond.resolve();
  assert.deepEqual(await sent, { ok: true });
  assert.deepEqual(calls, [{ url: "/auth/callback" + query, host: "127.0.0.1:" + port, method: "GET" }]);
  finished.resolve();
  const terminal = (await stream.next()).value;
  assert.equal(terminal?.type, "succeeded");
  assert.equal((await stream.next()).done, true);
  assert.doesNotMatch(JSON.stringify([terminal, logs]), /fixture(%2B|\+)|auth\/callback\?code=/);
  await assert.rejects(client.submitLoginCallback("loop", { callbackUrl: redirect + query }, signal),
    { status: 409, code: "LOGIN_NOT_ACTIVE" });
});

test("remote-browser AGY sends the matching hosted callback to ACP and closes the authorization box", async (t) => {
  const state = "fixture-state";
  const redirect = "https://antigravity.google/oauth-callback";
  const authUrl = "https://accounts.google.com/o/oauth2/auth?state=" + state + "&redirect_uri=" + encodeURIComponent(redirect);
  const writes: string[] = [];
  const exited = deferred();
  const { client, browser } = await gatewayFixture(t, {}, (command) => {
    if (command.bin === "script") {
      assert.deepEqual(command.args, ["-qefc", "agy acp --login", "/dev/null"]);
      queueMicrotask(() => command.onOutput?.("stderr", authUrl + "\n"));
      return {
        done: exited.promise.then(() => ({ code: 0, signal: null })),
        async stop() { exited.resolve(); },
        async writeInput(value) { writes.push(value); exited.resolve(); },
      };
    }
    return mockExecutor(() => {
      command.onOutput?.("stdout", JSON.stringify({ authenticated: writes.length > 0 }));
      return 0;
    })(command);
  });
  const signal = AbortSignal.timeout(5000);
  await client.createProfile("agy-remote", "antigravity", signal);
  await client.startBrowser({ profileId: "agy-remote", idleTimeoutSec: 600 }, signal);
  const stream = client.login("agy-remote", { mode: "remote-browser" }, signal)[Symbol.asyncIterator]();
  assert.equal((await stream.next()).value?.type, "waiting");
  assert.equal((await stream.next()).value?.type, "browser_opened");
  browser.updateTab("first", redirect + "?code=wrong&state=unrelated");
  await delay(300, undefined, { signal });
  assert.deepEqual(writes, []);
  const tab = browser.pages.get("first");
  assert.ok(tab);
  assert.ok(tab.methods.some(({ method }) => method === "Network.enable"));
  tab.emit("Network.requestWillBeSent", { type: "Document", frameId: "first",
    request: { url: redirect + "?code=synthetic-code&state=" + state } });
  browser.updateTab("first", redirect);
  assert.equal((await stream.next()).value?.type, "succeeded");
  assert.equal((await stream.next()).done, true);
  assert.equal((await client.authStatus("agy-remote", signal)).status, "authenticated");
  assert.deepEqual(writes, ["synthetic-code\n"]);
  assert.equal(tab.methods.some(({ method }) => method === "Runtime.evaluate"), false);
  assert.deepEqual((await client.info(signal)).browser, { status: "stopped" });
  assert.equal(browser.state.stops, 1);
});

test("remote-browser AGY forwards the code displayed on a clean hosted callback page only once", async (t) => {
  const state = "fixture-state";
  const redirect = "https://antigravity.google/oauth-callback";
  const code = "4/fixture-visible-callback-value==";
  const authUrl = "https://accounts.google.com/o/oauth2/auth?state=" + state + "&redirect_uri=" + encodeURIComponent(redirect);
  const writes: string[] = [];
  const logs: string[] = [];
  const exited = deferred();
  const { client, browser } = await gatewayFixture(t, { log(line) { logs.push(line); } }, (command) => {
    if (command.bin === "script") {
      assert.deepEqual(command.args, ["-qefc", "agy acp --login", "/dev/null"]);
      queueMicrotask(() => command.onOutput?.("stderr", authUrl + "\n"));
      return {
        done: exited.promise.then(() => ({ code: 0, signal: null })),
        async stop() { exited.resolve(); },
        async writeInput(value) { writes.push(value); exited.resolve(); },
      };
    }
    return mockExecutor(() => {
      command.onOutput?.("stdout", JSON.stringify({ authenticated: writes.length > 0 }));
      return 0;
    })(command);
  });
  const signal = AbortSignal.timeout(5000);
  await client.createProfile("agy-visible", "antigravity", signal);
  await client.startBrowser({ profileId: "agy-visible", idleTimeoutSec: 600 }, signal);
  const stream = client.login("agy-visible", { mode: "remote-browser" }, signal)[Symbol.asyncIterator]();
  assert.equal((await stream.next()).value?.type, "waiting");
  assert.equal((await stream.next()).value?.type, "browser_opened");
  const tab = browser.pages.get("first");
  assert.ok(tab);
  let evaluations = 0;
  browser.state.evaluate = (expression, id) => {
    assert.equal(browser.tabs.get(id)?.url, redirect);
    assert.ok(expression.includes("https://antigravity.google"));
    evaluations++;
    return code;
  };
  await delay(250, undefined, { signal });
  assert.equal(evaluations, 0);
  browser.updateTab("first", redirect);
  const terminal = (await stream.next()).value;
  assert.equal(terminal?.type, "succeeded");
  assert.equal((await stream.next()).done, true);
  assert.equal((await client.authStatus("agy-visible", signal)).status, "authenticated");
  assert.equal(evaluations, 1);
  assert.deepEqual(writes, [code + "\n"]);
  assert.equal(browser.state.stops, 1);
  assert.ok(!JSON.stringify([terminal, logs]).includes(code));
});

test("clipboard reads short text only from the matching active authorization browser", async (t) => {
  const { browser, client } = await gatewayFixture(t);
  await client.createProfile("clipboard", "codex");
  await client.startBrowser({ profileId: "clipboard" });
  browser.updateTab("first", "https://auth.example.test/authorize");
  await assert.rejects(client.browserClipboard("other"), { status: 409, code: "BROWSER_REQUIRED" });
  browser.state.clipboard = "synthetic clipboard";
  assert.deepEqual(await client.browserClipboard("clipboard"), { text: "synthetic clipboard" });
  const permissions = browser.root.methods.filter(({ method }) => method === "Browser.setPermission");
  assert.deepEqual(permissions.map(({ params }) => [params.origin, params.setting]), [
    ["https://auth.example.test", "granted"], ["https://auth.example.test", "prompt"],
  ]);
  browser.state.clipboard = "x".repeat(513);
  await assert.rejects(client.browserClipboard("clipboard"), { status: 409, code: "BROWSER_CLIPBOARD_TEXT_REQUIRED" });
});

for (const direct of [false, true]) {
  test("hosted OAuth accepts " + (direct ? "a code with state" : "the matching callback URL") + " once via PTY", async (t) => {
    const log: string[] = [];
    const input: string[] = [];
    const finished = deferred();
    const signedIn = deferred();
    const redirectOrigin = "https://antigravity.google";
    const redirectPath = "/oauth-callback";
    const redirect = redirectOrigin + redirectPath;
    const state = "private-fixture-state";
    const code = "4/fixture+code==";
    const authUrl = "https://accounts.google.com/o/oauth2/auth?state=" + state + "&redirect_uri=" +
      encodeURIComponent(redirect);
    const { client, browser } = await gatewayFixture(t, { log: (line) => log.push(line) }, (command) => {
      if (command.bin === "script") {
        assert.equal(command.env.GEMINI_FORCE_FILE_STORAGE, "true");
        assert.deepEqual(command.args, ["-qefc", "agy acp --login", "/dev/null"]);
        queueMicrotask(() => command.onOutput?.("stderr", "Open " + authUrl + "\n"));
        return { done: finished.promise.then(() => ({ code: 0, signal: null })),
          async stop() { finished.resolve(); signedIn.resolve(); },
          async writeInput(data) { input.push(data); signedIn.resolve(); } };
      }
      return mockExecutor(async () => {
        await signedIn.promise;
        command.onOutput?.("stdout", '{"authenticated":true}');
        return 0;
      })(command);
    });
    const signal = AbortSignal.timeout(5000);
    await client.createProfile("agy", "antigravity", signal);
    const stream = client.login("agy", { mode: "client-proxy" }, signal)[Symbol.asyncIterator]();
    await stream.next();
    assert.deepEqual((await stream.next()).value,
      { type: "auth_url", profileId: "agy", url: authUrl, callback: { kind: "code", redirectOrigin, redirectPath } });
    const correct = "?state=" + state + "&code=" + encodeURIComponent(code);
    for (const bad of [
      { code, state: "wrong" }, { code }, { code: code + "\n", state }, { code: "x".repeat(513), state },
      { callbackUrl: "http://antigravity.google" + redirectPath + correct },
      { callbackUrl: "https://wrong.example.test" + redirectPath + correct },
      { callbackUrl: redirect + "/bad" + correct }, { callbackUrl: redirect + correct + "&code=second" },
      { callbackUrl: redirect + "?state=" + state + "&code=bad%0A" },
      { callbackUrl: redirect + correct, code, state },
    ]) {
      await assert.rejects(client.submitLoginCallback("agy", bad, signal), { status: 400 });
    }
    assert.deepEqual(input, []);
    assert.deepEqual(await client.submitLoginCallback("agy", direct ? { code, state } : { callbackUrl: redirect + correct },
      signal), { ok: true });
    assert.deepEqual(input, [code + "\n"]);
    finished.resolve();
    assert.equal((await stream.next()).value?.type, "succeeded");
    assert.equal((await stream.next()).done, true);
    assert.equal(browser.state.starts, 0);
    assert.ok(!log.some((line) => line.includes(code) || line.includes(encodeURIComponent(code)) || line.includes(redirect)));
  });
}

test("disconnecting a client-proxy stream terminates its PTY and revokes the callback", async (t) => {
  const stopped = deferred();
  const { client } = await gatewayFixture(t, {}, (command) => {
    command.signal?.addEventListener("abort", stopped.resolve, { once: true });
    assert.equal(command.env.CLAUDE_CODE_FULL_SIGN_IN_LINK, "1");
    queueMicrotask(() => command.onOutput?.("stdout",
      "Open https://auth.example.test/start?code=true&redirect_uri=https%3A%2F%2Fauth.example.test%2Ffinish\n"));
    return { done: stopped.promise.then(() => ({ code: null, signal: "SIGTERM" })),
      async stop() { stopped.resolve(); }, async writeInput() { assert.fail("Disconnected PTY"); } };
  });
  const signal = AbortSignal.timeout(4000);
  await client.createProfile("cancel-login", "claude-code", signal);
  const stream = client.login("cancel-login", { mode: "client-proxy" }, signal)[Symbol.asyncIterator]();
  await stream.next();
  assert.equal((await stream.next()).value?.type, "auth_url");
  await stream.return?.();
  await Promise.race([stopped.promise, delay(2000, undefined, { signal, ref: false }).then(() => assert.fail("PTY was not stopped"))]);
  await assert.rejects(client.submitLoginCallback("cancel-login", { code: "late-code" }, signal),
    { status: 409, code: "LOGIN_NOT_ACTIVE" });
});

test("Claude receives the validated hosted authorization code in its native code-and-state format", async (t) => {
  const exit = deferred();
  let nativeInput: string | undefined;
  const state = "claude-fixture-state";
  const redirect = "https://platform.claude.com/oauth/code/callback";
  const url = "https://claude.ai/oauth/authorize?code=true&state=" + state + "&redirect_uri=" + encodeURIComponent(redirect);
  const { client } = await gatewayFixture(t, {}, (command) => {
    if (command.bin === "script") {
      assert.equal(command.env.CLAUDE_CODE_FULL_SIGN_IN_LINK, "1");
      queueMicrotask(() => command.onOutput?.("stdout", url + "\n"));
      command.signal?.addEventListener("abort", exit.resolve, { once: true });
      return {
        done: exit.promise.then(() => ({ code: 0, signal: null })),
        async stop() { exit.resolve(); },
        async writeInput(data) { nativeInput = data; exit.resolve(); },
      };
    }
    return mockExecutor(() => { command.onOutput?.("stdout", '{"loggedIn":true}'); return 0; })(command);
  });
  const signal = AbortSignal.timeout(5000);
  await client.createProfile("claude-code", "claude-code", signal);
  const stream = client.login("claude-code", { mode: "client-proxy" }, signal)[Symbol.asyncIterator]();
  await stream.next();
  assert.deepEqual((await stream.next()).value, { type: "auth_url", profileId: "claude-code", url,
    callback: { kind: "code", redirectOrigin: "https://platform.claude.com", redirectPath: "/oauth/code/callback" } });
  await assert.rejects(client.submitLoginCallback("claude-code", { code: "example", state: "wrong" }, signal),
    { status: 400, code: "INVALID_LOGIN_CALLBACK" });
  assert.deepEqual(await client.submitLoginCallback("claude-code", { code: "example", state }, signal), { ok: true });
  assert.equal(nativeInput, "example#" + state + "\n");
  assert.equal((await stream.next()).value?.type, "succeeded");
  assert.equal((await stream.next()).done, true);
});

test("the profiles API lists cache state and logs out without deleting the profile", async (t) => {
  const { client, gateway, url } = await gatewayFixture(t);
  const id = "retained";
  const record = await client.createProfile(id, "codex");
  const profile = await gateway.profiles.get(id);
  const cache = join(profile.chrome, "cache");
  const credentials = join(profile.home, ".codex", "auth.json");
  await writeFile(credentials, "fixture");
  await writeFile(cache, "fixture");
  await writeFile(join(profile.emptyCwd, "history"), "keep");
  assert.deepEqual(await client.listProfiles(), { profiles: [{ ...record, authType: "account", busy: false, activeRunIds: [], hasBrowserCache: true }] });
  assert.deepEqual((await client.info()).profiles, [id]);
  await client.startBrowser({ profileId: id });
  assert.deepEqual(await client.logout(id, { clearBrowserCache: false }),
    { status: "logged_out", profileId: id, clearedBrowserCache: false });
  assert.deepEqual((await client.info()).browser, { status: "stopped" });
  assert.equal(await readFile(cache, "utf8"), "fixture");
  await assert.rejects(readFile(credentials), { code: "ENOENT" });

  for (const [path, input] of [
    ["/v1/browser/stop", { clearCache: true }],
    ["/v1/browser/stop", { profileId: id, clearCache: "true" }],
    ["/v1/profiles/" + id + "/logout", { clearBrowserCache: null }],
  ] as const) {
    const response = await fetch(url + path, { method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" }, body: JSON.stringify(input) });
    assert.equal(response.status, 400);
    await response.body?.cancel();
  }
  await client.startBrowser({ profileId: id });
  assert.deepEqual(await client.stopBrowser(undefined, id), { status: "stopped" });
  assert.equal(await readFile(cache, "utf8"), "fixture");
  await client.startBrowser({ profileId: id });
  assert.deepEqual(await client.stopBrowser(undefined, { profileId: id, clearCache: true }), { status: "stopped" });
  assert.deepEqual(await readdir(profile.chrome), []);

  await writeFile(credentials, "fixture");
  await writeFile(cache, "other fixture");
  assert.deepEqual(await client.logout(id), { status: "logged_out", profileId: id, clearedBrowserCache: true });
  assert.deepEqual(await client.listProfiles(), { profiles: [{ ...record, authType: "account", busy: false, activeRunIds: [], hasBrowserCache: false }] });
  assert.equal(await readFile(join(profile.emptyCwd, "history"), "utf8"), "keep");
  await assert.rejects(readFile(credentials), { code: "ENOENT" });
  await assert.rejects(client.logout("missing"), { status: 404, code: "PROFILE_NOT_FOUND" });
});

test("remote login clears Chrome cache after success by default and retains it on opt-out or failure", async (t) => {
  let failLogin = false;
  const { browser, client, gateway } = await gatewayFixture(t, {}, mockExecutor(command => {
    if (command.bin === "script") {
      command.onOutput?.("stdout", "https://auth.example.test/authorize\n");
      return failLogin ? 1 : 0;
    }
    command.onOutput?.("stdout", '{"loggedIn":true}');
    return 0;
  }));
  const id = "login-cache";
  await client.createProfile(id, "claude-code");
  const profile = await gateway.profiles.get(id);
  await writeFile(join(profile.home, ".claude", ".credentials.json"), "fixture");
  for (const [loginFails, clearBrowserCacheOnComplete] of [[false, undefined], [false, false], [true, true]] as const) {
    failLogin = loginFails;
    await client.startBrowser({ profileId: id });
    await writeFile(join(profile.chrome, "cache"), "fixture");
    const events = await collect(client.login(id, { clearBrowserCacheOnComplete }, AbortSignal.timeout(5000)));
    assert.equal(events.at(-1)?.type, loginFails ? "failed" : "succeeded");
    assert.deepEqual(await readdir(profile.chrome), loginFails || clearBrowserCacheOnComplete === false ? ["cache"] : []);
    assert.equal(await readFile(join(profile.home, ".claude", ".credentials.json"), "utf8"), "fixture");
  }
  assert.equal(browser.state.stops, 3);
});

test("browser HTTP endpoints authenticate, validate and forward only supported input without logging text", async (t) => {
  const logs: string[] = [];
  const { browser, client, url } = await gatewayFixture(t, { log: (line) => logs.push(line) });
  for (const [path, method] of [["stream", "GET"], ["input", "POST"], ["tab", "POST"]]) {
    const rejected = await fetch(url + "/v1/browser/" + path, { method });
    assert.equal(rejected.status, 401);
    await rejected.body?.cancel();
  }
  const profileId = "input";
  await client.createProfile(profileId, "codex");
  const box = await client.startBrowser({ profileId, idleTimeoutSec: 5 });
  const stream = client.browserStream(AbortSignal.timeout(4000))[Symbol.asyncIterator]();
  assert.deepEqual((await stream.next()).value,
    { type: "tabs", tabs: [{ id: "first", title: "", origin: "", active: true }] });
  await assert.rejects(collect(client.browserStream()), { status: 409, code: "BROWSER_VIEWER_BUSY" });

  const sample = "  /Users/synthetic/秘密\\🦊  ";
  for (const input of [
    { type: "click", x: -1, y: 0 }, { type: "click", x: 0, y: BROWSER_HEIGHT + 1 },
    { type: "click", x: 0, y: 0, clickCount: 3 }, { type: "click", x: 0, y: 0, button: "middle" },
    { type: "wheel", x: 0, y: 0, deltaX: 0, deltaY: "10" },
    { type: "key", key: "F12" }, { type: "key", key: "Ctrl+L" },
    { type: "text", text: "🦊".repeat(513) }, { type: "text", text: sample + "\0" },
    { type: "text", text: sample, submit: "true" },
  ]) {
    const rejected = await fetch(url + "/v1/browser/input", { method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" }, body: JSON.stringify({ profileId, ...input }) });
    assert.equal(rejected.status, 400);
    assert.ok(!(await rejected.text()).includes(sample));
  }
  const nonfinite = await fetch(url + "/v1/browser/input", { method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: '{"profileId":"input","type":"click","x":1e999,"y":0}' });
  assert.equal(nonfinite.status, 400);
  await nonfinite.body?.cancel();
  await assert.rejects(client.browserInput({ profileId: "another", type: "refresh" }), { code: "BROWSER_REQUIRED" });
  await assert.rejects(client.selectBrowserTab({ profileId, tabId: "missing" }), { code: "BROWSER_TAB_NOT_FOUND" });
  await client.selectBrowserTab({ profileId, tabId: "first" });
  await client.browserInput({ profileId, type: "click", x: BROWSER_WIDTH, y: BROWSER_HEIGHT, button: "right", clickCount: 2 });
  await client.browserInput({ profileId, type: "wheel", x: 80.25, y: 90, deltaX: -10, deltaY: 250 });
  await client.browserInput({ profileId, type: "key", key: "SelectAll" });
  await client.browserInput({ profileId, type: "text", text: sample, submit: true });
  await client.browserInput({ profileId, type: "refresh" });
  await client.browserInput({ profileId, type: "back" });

  const seen = browser.pages.get("first")!.methods.slice(-13);
  assert.deepEqual(seen.map(({ method }) => method), [
    "Input.dispatchMouseEvent", "Input.dispatchMouseEvent", "Input.dispatchMouseEvent", "Input.dispatchMouseEvent",
    "Input.dispatchKeyEvent", "Input.dispatchKeyEvent", "Input.insertText", "Input.dispatchKeyEvent", "Input.dispatchKeyEvent",
    "Input.dispatchKeyEvent",
    "Page.reload", "Page.getNavigationHistory", "Page.navigateToHistoryEntry",
  ]);
  assert.deepEqual(seen.slice(0, 4).map(({ params }) => params.type), ["mouseMoved", "mousePressed", "mouseReleased", "mouseWheel"]);
  assert.deepEqual(seen[1]?.params, { type: "mousePressed", x: BROWSER_WIDTH, y: BROWSER_HEIGHT,
    button: "right", buttons: 2, clickCount: 2 });
  assert.deepEqual(seen[3]?.params, { type: "mouseWheel", x: 80.25, y: 90, deltaX: -10, deltaY: 250 });
  assert.deepEqual(seen[4]?.params, { type: "rawKeyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 });
  assert.equal(seen[5]?.params.type, "keyUp");
  assert.deepEqual(seen[6]?.params, { text: sample });
  assert.equal(seen[7]?.params.key, "Enter");
  assert.equal(seen[8]?.params.type, "char");
  assert.equal(seen[8]?.params.text, "\r");
  assert.equal(seen[9]?.params.type, "keyUp");
  assert.deepEqual(seen[12]?.params, { entryId: 17 });
  assert.ok(!logs.join("\n").includes(sample.trim()));
  const refreshed = (await client.info()).browser;
  assert.ok(refreshed.status === "running" && refreshed.expiresAt > box.expiresAt);
  await client.stopBrowser();
  assert.deepEqual((await stream.next()).value, { type: "closed", reason: "browser_stopped" });
  assert.equal((await stream.next()).done, true);
});

test("Codex and AGY streams expose their session IDs and completion in VPS workspace mode", async (t) => {
  const fixture = await gatewayFixture(t, {}, mockExecutor((command) => {
    if (command.bin === "codex") pushEvents(command, [
      { type: "thread.started", thread_id: "codex-thread" },
      { type: "item.completed", item: { type: "agent_message", text: "Codex" } },
      { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
    ]);
    if (command.bin === "agy") pushEvents(command, [
      { event: "init", conversation_id: "agy-thread", init: { cwd: command.cwd } },
      { event: "step_update", step_update: { step_type: "agent_response", text_delta: "AGY" } },
      { event: "result", result: { conversation_id: "agy-thread", status: "SUCCESS", response: "AGY",
        usage: { input_tokens: 1, output_tokens: 1 } } },
    ]);
    assert.ok(command.cwd.endsWith(join("workspaces", "project")));
    return 0;
  }));
  await mkdir(join(fixture.gateway.profiles.workspacesRoot, "project"));
  for (const [cli, thread] of [["codex", "codex-thread"], ["antigravity", "agy-thread"]] as const satisfies
    readonly (readonly [CliId, string])[]) {
    await fixture.client.createProfile(cli, cli);
    const result = await collect(fixture.client.run({ profileId: cli, message: "hi", workspaceMode: "vps-workspace",
      vpsWorkspace: "project" }));
    assert.deepEqual(result.map((event) => event.type), ["started", "text_delta", "usage", "completed"]);
    const completed = result.at(-1);
    assert.equal(completed?.type === "completed" && completed.sessionId, thread);
  }
});

test("SSE classifies bounded CLI diagnostics and failed turns without returning their raw text", async (t) => {
  const secret = "synthetic-credential-marker";
  const logs: string[] = [];
  const { client, url } = await gatewayFixture(t, { guard: { minRunIntervalMs: 0 }, log: line => logs.push(line) },
    mockExecutor(command => {
      if (command.bin === "claude") {
        command.onOutput?.("stderr", "quota exceeded " + "x".repeat(8192) + "\nauthentication re");
        command.onOutput?.("stderr", "quired " + secret);
        return 2;
      }
      if (command.bin === "codex") {
        command.onOutput?.("stdout", JSON.stringify({ type: "turn.failed", error: { message: "thread not found " + secret } }));
      } else {
        pushEvents(command, [{ event: "result", result: { status: "FAILURE", error: { code: "model_not_found", message: secret } } }]);
      }
      return 0;
    }));
  for (const [cli, code] of [
    ["claude-code", "CLI_AUTH_EXPIRED"], ["codex", "CLI_SESSION_NOT_FOUND"], ["antigravity", "CLI_MODEL_UNAVAILABLE"],
  ] as const) {
    await client.createProfile(cli, cli);
    const events = await collect(client.run({ profileId: cli, message: "hello" }));
    const terminal = events.at(-1);
    assert.ok(terminal?.type === "error");
    assert.equal(terminal.code, code);
    assert.ok(!JSON.stringify(events).includes(secret));
  }
  assert.ok(!logs.join("\n").includes(secret));
  for (const permissionMode of [null, false, "full", ["plan"]]) {
    const response = await fetch(url + "/v1/runs", { method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ profileId: "codex", message: "hello", permissionMode }) });
    assert.equal(response.status, 400);
    await response.body?.cancel();
  }
});

async function waitUntil(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 5000;
  while (!await check()) {
    if (Date.now() >= deadline) throw new Error("The expected cleanup did not finish.");
    await delay(30);
  }
}

test("cancel, disconnect, timeout and delete stop a real local subprocess and clear run files",
  { timeout: 20000 }, async (t) => {
    let exited = 0;
    const execute: Executor = (command) => {
      assert.ok(command.args.includes("--image"));
      const code = 'console.log(JSON.stringify({type:"thread.started",thread_id:"child-fixture"})); ' +
        'setInterval(() => {}, 1000);';
      const proc = spawnManaged({ ...command, bin: process.execPath, args: ["-e", code] });
      void proc.done.then(() => { exited++; }, () => { exited++; });
      return proc;
    };
    const { client, gateway } = await gatewayFixture(t, { guard: { minRunIntervalMs: 0 } }, execute);
    await client.createProfile("p", "codex");
    const profile = await gateway.profiles.get("p");
    const run = (runId: string, timeoutSec?: number) => client.run({ profileId: "p", runId,
      message: "hello", timeoutSec, images: [{ mediaType: "image/png", dataBase64: png.toString("base64") }] });
    const consume = async (it: AsyncIterator<RunStreamEvent>) => {
      const events: RunStreamEvent[] = [];
      for (let item = await it.next(); !item.done; item = await it.next()) events.push(item.value);
      return events;
    };
    const first = run("cancel-me")[Symbol.asyncIterator]();
    assert.equal((await first.next()).value?.type, "started");
    assert.equal((await readdir(profile.tmp)).length, 1);
    const { runs } = await client.listRuns();
    assert.equal(runs.length, 1);
    const startedAt = runs[0]?.startedAt;
    assert.ok(startedAt && startedAt <= Date.now());
    assert.deepEqual(runs[0], { runId: "cancel-me", profileId: "p", cli: "codex", workspaceMode: "local-bridge", startedAt });
    const active = (await client.listProfiles()).profiles[0]!;
    assert.deepEqual(active.activeRunIds, ["cancel-me"]);
    await assert.rejects(client.deleteIdleProfile("p", active.instanceId!), { code: "PROFILE_BUSY" });
    assert.equal((await client.listProfiles()).profiles[0]?.busy, true);
    await assert.rejects(client.logout("p"), { status: 409, code: "PROFILE_BUSY" });
    await assert.rejects(client.stopBrowser(undefined, { profileId: "p", clearCache: true }),
      { status: 409, code: "PROFILE_BUSY" });
    await assert.rejects(collect(run("second")), { code: "PROFILE_BUSY" });
    assert.deepEqual(await client.cancel("cancel-me"), { status: "cancelling", runId: "cancel-me" });
    assert.deepEqual(await consume(first), [{ type: "aborted", runId: "cancel-me", reason: "cancelled" }]);
    assert.deepEqual(await readdir(profile.tmp), []);
    assert.deepEqual(await client.listRuns(), { runs: [] });
    assert.equal((await client.listProfiles()).profiles[0]?.busy, false);

    const disconnect = run("disconnect-me")[Symbol.asyncIterator]();
    assert.equal((await disconnect.next()).value?.type, "started");
    await disconnect.return?.();
    await waitUntil(async () => exited === 2 && (await readdir(profile.tmp)).length === 0);

    const timeout = await collect(run("timeout-me", 1));
    assert.deepEqual(timeout.at(-1), { type: "aborted", runId: "timeout-me", reason: "timeout" });
    assert.deepEqual(await readdir(profile.tmp), []);

    const deleting = run("delete-me")[Symbol.asyncIterator]();
    assert.equal((await deleting.next()).value?.type, "started");
    await client.deleteProfile("p");
    assert.deepEqual(await consume(deleting), [{ type: "aborted", runId: "delete-me", reason: "profile_deleted" }]);
    assert.equal(exited, 4);
    await assert.rejects(readdir(profile.root), { code: "ENOENT" });
  });

test("client parses chunked UTF-8, comments, multiline and mixed SSE newline styles", async () => {
  const chunks = new TextEncoder().encode('\ufeff: ping\r\n\r\nevent: text_delta\rdata: {"type":"text_delta",\rdata: "delta":"你好"}\r\r' +
    'event: completed\ndata: {"type":"completed","runId":"r","exitCode":0}\n\n');
  const client = new VagClient({ baseUrl: "http://127.0.0.1:8000", token: TOKEN, fetch: async () =>
    new Response(new ReadableStream({
      start(controller) {
        for (const byte of chunks) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    }), { headers: { "Content-Type": "text/event-stream" } }),
  });
  const result = await collect(client.run({ profileId: "a", message: "hi" }));
  assert.deepEqual(result, [{ type: "text_delta", delta: "你好" }, { type: "completed", runId: "r", exitCode: 0 }]);
  const bad = new VagClient({ baseUrl: "http://127.0.0.1:8000", token: TOKEN, fetch: async () =>
    new Response(": ping\n\n", { headers: { "Content-Type": "text/event-stream" } }),
  });
  await assert.rejects(collect(bad.run({ profileId: "a", message: "hi" })),
    (error) => error instanceof VagClientError && error.code === "INCOMPLETE_STREAM");
});

test("ambiguous AGY response keeps the cache and cannot complete the login", async t => {
  const { client, gateway } = await gatewayFixture(t, {}, mockExecutor(c => {
    c.onOutput?.("stdout", '{"status":"unknown"}');
    return 0;
  }));
  await client.createProfile("a", "antigravity");
  const p = await gateway.profiles.get("a");
  await writeFile(join(p.chrome, "keep"), "fixture");
  await client.startBrowser({ profileId: "a" });
  assert.deepEqual((await collect(client.login("a"))).map(e => e.type), ["waiting", "failed"]);
  assert.deepEqual(await readdir(p.chrome), ["keep"]);
});

test("scoped viewer rejects old, unbound and competing clients and protects idle deletion", async t => {
  const { client } = await gatewayFixture(t);
  assert.ok((await client.info()).capabilities?.includes("browser-session"));
  const first = await client.createProfile("a", "codex");
  const old = client.withBrowserSession("a".repeat(32));
  const next = client.withBrowserSession("b".repeat(32));
  await old.startBrowser({ profileId: "a" });
  await old.stopBrowser(undefined, "a");
  await next.startBrowser({ profileId: "a" });
  for (const other of [old, client]) {
    for (const attempt of [
      () => other.stopBrowser(undefined, "a"), () => other.startBrowser({ profileId: "a" }),
      () => other.browserClipboard("a"), () => collect(other.browserStream()), () => collect(other.login("a")),
      () => other.browserInput({ profileId: "a", type: "refresh" }), () => other.logout("a"),
    ]) await assert.rejects(attempt(), { code: "BROWSER_BUSY" });
  }
  await assert.rejects(client.deleteIdleProfile("a", first.instanceId!), { status: 409 });
  await next.stopBrowser(undefined, "a");
  await client.deleteIdleProfile("a", first.instanceId!);
  const second = await client.createProfile("a", "codex");
  await assert.rejects(client.deleteIdleProfile("a", first.instanceId!), { status: 409 });
  await client.deleteIdleProfile("a", second.instanceId!);
});

test("Codex API profiles use the gateway for models and Responses and isolate the stored key", async t => {
  const secret = "fixture-provider-key";
  const requests: string[] = [];
  const provider = createServer((req, res) => {
    requests.push(req.url!);
    if (req.headers.authorization !== "Bearer " + secret) { res.writeHead(401).end(); return; }
    if (req.url === "/v1/models") {
      res.end(JSON.stringify({ data: [{ id: "studio/model" }, { id: "studio/model" }, { id: secret }, { id: "bad\n" }] }));
    } else if (req.url === "/v1/responses") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("event: response.completed\ndata: ");
      setImmediate(() => res.end('{"type":"response.completed"}\n\n'));
    } else { res.writeHead(302, { Location: "/v1/models" }).end(); }
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { provider.close(); });
  const baseUrl = "http://127.0.0.1:" + (provider.address() as AddressInfo).port + "/v1";
  const config = { baseUrl, apiKey: secret, model: "studio/model" };
  const calls: Command[] = [];
  const { client, gateway } = await gatewayFixture(t, {}, mockExecutor(command => {
    if (command.args.includes("exec")) {
      calls.push(command);
      pushEvents(command, [{ type: "thread.started", thread_id: "api-run" }, { type: "turn.completed" }]);
    }
    return 0;
  }));
  assert.ok((await client.info()).capabilities?.includes("codex-api"));
  assert.deepEqual(await client.codexApi("models", config), { models: ["studio/model"] });
  await client.codexApi("test", config);
  assert.deepEqual(requests, ["/v1/models", "/v1/responses"]);
  await assert.rejects(client.codexApi("models", { ...config, apiKey: "wrong" }), { code: "API_DENIED" });
  for (const address of ["http://example.com/v1", "https://u:p@example.com", baseUrl + "/chat/completions"])
    await assert.rejects(client.codexApi("models", { ...config, baseUrl: address }), { code: "API_CONFIG" });
  await assert.rejects(client.codexApi("models", { ...config, baseUrl: baseUrl + "/redirect" }), { code: "API_MODELS" });
  await client.codexApi("create", config, undefined, "api-slot");
  await assert.rejects(client.codexApi("create", config, undefined, "api-slot"), { code: "API_EXISTS" });
  const list = await client.listProfiles();
  assert.equal(list.profiles[0]?.apiModel, config.model);
  assert.ok(!JSON.stringify(list).includes(secret));
  assert.equal((await client.authStatus("api-slot")).status, "authenticated");
  await collect(client.run({ profileId: "api-slot", message: "hello" }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.env.VAG_CODEX_API_KEY, secret);
  assert.ok(calls[0]!.args.includes(config.model));
  assert.ok(!calls[0]!.args.join(" ").includes(secret));
  const profile = await gateway.profiles.get("api-slot");
  await client.logout("api-slot");
  await assert.rejects(readFile(join(profile.home, ".codex", "vag-api.json")), { code: "ENOENT" });
  assert.equal((await client.listProfiles()).profiles[0]?.apiModel, undefined);
});

test("24 · Desktop manages both API types without starting a browser, replaying a stale edit or exposing credentials", async t => {
  const { randomUUID } = await import("node:crypto");
  const key = randomUUID();
  const log: string[] = [], requests: string[] = [];
  const provider = createServer((req, res) => {
    requests.push(req.url!);
    const claude = req.headers["x-api-key"] === key;
    const codex = req.headers.authorization === "Bearer " + key;
    if (claude === codex) return void res.writeHead(401).end();
    if (req.url === "/v1/models") {
      res.end(JSON.stringify({ data: [{ id: "demo" }, { id: key }, { id: "test-" + key }] }));
    } else if (claude && req.url === "/v1/messages") res.end(JSON.stringify({ id: "m" }));
    else if (codex && req.url === "/v1/responses") res.end('data: {"type":"response.completed"}\n\n');
    else res.writeHead(400).end();
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const root = "http://127.0.0.1:" + (provider.address() as AddressInfo).port;
  const { client, browser, url } = await gatewayFixture(t, {
    apiBases: { codex: new Set([root + "/v1"]), "claude-code": new Set([root]) }, log: line => log.push(line),
  });
  for (const cli of ["codex", "claude-code"] as const) {
    const profile = "interface-" + cli;
    const baseUrl = cli === "codex" ? root + "/v1" : root;
    const draft = { profile, baseUrl, model: "demo", apiKey: key };
    await assert.rejects(client.apiRole(cli, "create", { ...draft, baseUrl: "https://unlisted.example.test" }),
      { code: "API_TARGET" });
    const create = cli === "codex" ? client.codexApi("create", draft) : client.claudeApi("create", draft);
    const slot = (await create).slot!;
    const row = (await client.listProfiles()).profiles.find(p => p.id === profile)!;
    assert.equal(row.authType, "api");
    assert.equal(row.apiModel, "demo");
    assert.equal(row.accountBinding, undefined);
    assert.equal(row.hasBrowserCache, false);
    assert.ok(!JSON.stringify(row).includes(key));
    assert.deepEqual(row.api, slot);
    await assert.rejects(client.createProfile(profile, cli), { code: "API_CONFIGURED" });
    await assert.rejects(client.startBrowser({ profileId: profile }), { code: "API_CONFIGURED" });
    await assert.rejects(client.stopBrowser(undefined, { profileId: profile, clearCache: true }), { code: "API_CONFIGURED" });
    for (const mode of ["remote-browser", "client-proxy"] as const)
      await assert.rejects(collect(client.login(profile, { mode })), { code: "API_CONFIGURED" });
    assert.equal(browser.state.starts, 0);
    const models = await client.apiRole(cli, "models", slot);
    assert.ok(!JSON.stringify(models).includes(key));
    assert.deepEqual(models.models, ["demo"]);
    if (cli === "claude-code") {
      await assert.rejects(client.claudeApi("models", { ...slot, apiKey: randomUUID() }), { status: 502, code: "API_DENIED" });
      const alias = await fetch(url + "/v1/claude-api/models", { method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" }, body: JSON.stringify(slot) });
      assert.equal(alias.status, 200);
      assert.deepEqual(await alias.json(), models);
    }
    await client.apiRole(cli, "test", slot);
    await assert.rejects(client.apiRole(cli, "test", { ...slot, instanceId: randomUUID() }), { code: "API_CHANGED" });
    const next = (await client.apiRole(cli, "update", { ...slot, model: "new-model" })).slot!;
    assert.notEqual(next.revision, slot.revision);
    for (const action of ["test", "models", "update"] as const)
      await assert.rejects(client.apiRole(cli, action, slot), { code: "API_CHANGED" });
    await assert.rejects(client.deleteIdleProfile(profile, slot.instanceId), { code: "API_CHANGED" });
    await assert.rejects(client.deleteIdleProfile(profile, slot.instanceId, undefined, slot.revision), { code: "API_CHANGED" });
    await assert.rejects(client.deleteIdleProfile(profile, randomUUID(), undefined, next.revision), { code: "PROFILE_CHANGED" });
    await client.deleteIdleProfile(profile, next.instanceId, undefined, next.revision);
  }
  assert.deepEqual(requests, ["/v1/models", "/v1/responses", "/v1/models", "/v1/models", "/v1/models", "/v1/messages"]);
  assert.ok(!JSON.stringify(log).includes(key));
  assert.deepEqual((await client.listProfiles()).profiles, []);
});

test("24 · service access keeps Agent target policies separate, including after a policy change", async t => {
  const { randomUUID } = await import("node:crypto");
  const baseUrl = "https://provider.example.test";
  const draft = { baseUrl, apiKey: randomUUID(), model: "demo" };
  const legacy = await gatewayFixture(t);
  await assert.rejects(legacy.client.claudeApi("create", { ...draft, profile: "unlisted" }), { code: "API_TARGET" });
  for (const cli of ["codex", "claude-code"] as const) {
    const other = cli === "codex" ? "claude-code" : "codex";
    const targets = new Set([baseUrl]);
    const { client, browser } = await gatewayFixture(t, { apiBases: { [cli]: targets } });
    await assert.rejects(client.apiRole(other, "create", { ...draft, profile: "other" }), { code: "API_TARGET" });
    const official = (await client.apiRole(other, "create", { ...draft, profile: "default", baseUrl: "" })).slot!;
    assert.equal(official.baseUrl, other === "codex" ? "https://api.openai.com/v1" : "https://api.anthropic.com");
    const slot = (await client.apiRole(cli, "create", { ...draft, profile: "custom" })).slot!;
    targets.clear();
    await assert.rejects(client.apiRole(cli, "test", slot), { code: "API_TARGET" });
    await assert.rejects(client.authStatus(slot.profile), { code: "API_TARGET" });
    await assert.rejects(collect(client.run({ profileId: slot.profile, message: "offline" })), { code: "API_TARGET" });
    await client.deleteIdleProfile(slot.profile, slot.instanceId, undefined, slot.revision);
    assert.equal(browser.state.starts, 0);
  }
});

test("24 · legacy metadata and Codex API files are read without rewriting credentials or logging in", async t => {
  const { client, gateway, browser } = await gatewayFixture(t);
  const { randomUUID } = await import("node:crypto");
  for (const id of ["old-account", "old-api"]) {
    await client.createProfile(id, "codex");
    const profile = await gateway.profiles.get(id);
    await writeFile(join(profile.root, "meta.json"), JSON.stringify({ id, cli: "codex", createdAt: 42 }));
  }
  const api = await gateway.profiles.get("old-api");
  const path = join(api.home, ".codex", "vag-api.json");
  const raw = JSON.stringify({ apiKey: randomUUID(), baseUrl: "https://api.openai.com/v1", model: "legacy" });
  await writeFile(path, raw);
  const { profiles } = await client.listProfiles();
  assert.deepEqual(profiles.map(({ id, cli, apiModel }) => [id, cli, apiModel]),
    [["old-account", "codex", undefined], ["old-api", "codex", "legacy"]]);
  assert.deepEqual(profiles.map(p => p.authType), ["account", "api"]);
  assert.equal(profiles[1]!.api?.revision, "legacy-api-config");
  assert.equal(profiles[1]!.instanceId, "legacy-42");
  assert.deepEqual((await client.info()).profiles, ["old-account", "old-api"]);
  assert.ok((await readFile(path, "utf8")) === raw);
  assert.equal(browser.state.starts, 0);
});

test("B4 a v1 workspace writer blocks native ancestors and descendants until v1 completion", async t => {
  const { nativeFixture } = await import("./native-fixture.js");
  const { admin, state, executor, root, client } = await nativeFixture(t);
  await mkdir(join(root, "child"));
  for (const [workspace, overlapping] of [["project", "project/child"], ["project/child", "project"]] as const) {
    const gate = deferred();
    state.holdLegacy = gate.promise;
    const stream = admin.run({ profileId: "alice", message: "mock", workspaceMode: "vps-workspace",
      vpsWorkspace: workspace })[Symbol.asyncIterator]();
    try {
      assert.equal((await stream.next()).value.type, "started");
      await assert.rejects(client.prepareNative({ ...executor, vpsWorkspace: overlapping }), { code: "WORKSPACE_BUSY" });
    } finally { gate.resolve(); }
    await stream.next();
  }
  assert.equal((await client.prepareNative(executor)).state, "prepared");
});
