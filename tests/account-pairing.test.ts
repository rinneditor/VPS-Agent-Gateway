import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Grants } from "../src/security/grants.js";
import { VagClient } from "../src/sdk/client.js";
import type { ClientScope, RunChatRequest } from "../src/sdk/protocol.js";
import { accountBinding as currentBinding, standardScopes, type AccountHost } from "../src/server/account-roles.js";
import { ProfileStore } from "../src/security/profiles.js";
import { isolatedAccounts } from "../src/runners/isolated-account.js";
import { BWRAP, HOME } from "../src/runners/isolated-codex.js";
import { startGateway } from "../src/server/server.js";
import { collect, deferred, mockExecutor, scratch } from "./fixtures.js";

async function fixture(t: TestContext) {
  const home = await scratch(t);
  const permissions = { canRun: true, canLogin: true };
  const scopes = standardScopes(true, permissions, false);
  const grants = new Grants(join(home, "clients"), join(home, "anchor", "digest"), scopes);
  const workspace = join(home, "workspaces", "project");
  await mkdir(workspace, { recursive: true });
  await mkdir(join(home, "workspaces", "other"));
  const state = { accounts: 0, api: 0, callbacks: 0, logins: 0, stopped: 0, auth: "authenticated" as "authenticated" | "expired" | "unknown",
    url: "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state=valid" };
  const finish = deferred();
  const accountHost: AccountHost = {
    ...permissions,
    info: { cli: "codex", available: true, version: "0.178.0", images: true },
    async authStatus() { return { status: state.auth }; },
    async startLogin(p, ctx) {
      state.logins++;
      if (ctx.mode !== "client-browser") throw new Error("Unexpected login mode");
      ctx.emit({ type: "waiting", profileId: p.id });
      ctx.onAuthUrl(state.url, { kind: "loopback", port: 1455, path: "/auth/callback" }, async () => { state.callbacks++; });
      await Promise.race([finish.promise, new Promise(resolve => ctx.signal.addEventListener("abort", resolve, { once: true }))]);
      state.stopped++;
      ctx.signal.throwIfAborted();
      return { status: "authenticated" };
    },
    async run(_profile, _input, ctx) {
      assert.equal(ctx.cwd, workspace);
      assert.ok(ctx.grantId);
      state.accounts++;
      ctx.sink.session("owned-thread");
      ctx.sink.emit({ type: "text_delta", delta: "OK" });
    },
  };
  const apiHost = { info: accountHost.info, bases: new Set(["https://example.test/v1", "https://api.openai.com/v1"]),
    async run() { state.api++; } };
  // No BrowserDriver, Desktop, or service-token runner is supplied.
  const gateway = await startGateway({ home, port: 0, token: "legacy", accountHost, apiHost,
    clients: { grants, profiles: ["account", "new-slot", "pool"], workspaces: ["project"] },
    guard: { minRunIntervalMs: 0 } });
  t.after(async () => { finish.resolve(); await gateway.close(); });
  const baseUrl = "http://127.0.0.1:" + gateway.address.port;
  const admin = new VagClient({ baseUrl, token: "legacy" });
  await admin.createProfile("account", "codex");
  await admin.createProfile("hidden", "codex");
  const connect = async (requested: ClientScope[] = scopes) => {
    const pair = grants.pair({ version: 1, requestId: randomUUID(), clientId: randomUUID(), label: "CW", scopes: requested });
    const client = new VagClient({ baseUrl, token: pair.token });
    await client.activateClient(pair);
    return client;
  };
  const client = await connect();
  const accountBinding = (await client.listProfiles()).profiles[0]!.accountBinding!;
  const input: RunChatRequest = { profileId: "account", accountBinding, workspaceMode: "vps-workspace",
    permissionMode: "plan", vpsWorkspace: "project", message: "Reply OK" };
  return { admin, client, connect, gateway, accountBinding, input, finish, state };
}

test("22 · pairing is read-only by default and account use is separate from login", async t => {
  assert.deepEqual(standardScopes(false, undefined, false), ["node:read"]);
  assert.deepEqual(standardScopes(true, undefined, false), ["node:read", "runs:use", "profiles:api"]);
  assert.deepEqual(standardScopes(false, { canRun: false, canLogin: true }, false), ["node:read", "profiles:manage"]);
  assert.deepEqual(standardScopes(false, { canRun: true, canLogin: false }, true), ["node:read", "runs:use", "native:use"]);
  const { client, connect, accountBinding, input, state } = await fixture(t);
  const reader = await connect(["node:read"]);
  assert.deepEqual((await reader.listProfiles()).profiles.map(p => p.id), ["account"]);
  assert.equal((await reader.listProfiles()).profiles[0]!.accountBinding, undefined);
  assert.deepEqual(await reader.workspaces(), { workspaces: ["project"] });
  assert.deepEqual((await reader.info()).capabilities, ["client-pairing-v1"]);
  await assert.rejects(collect(reader.run(input)), { status: 403 });
  const worker = await connect(["node:read", "runs:use"]);
  assert.equal((await worker.authStatus("account")).status, "authenticated");
  const info = await worker.info();
  assert.ok(info.capabilities?.includes("codex-account-roles-v1"));
  assert.ok(!info.capabilities?.includes("client-browser-login-v1"));
  await assert.rejects(collect(worker.login("account", { mode: "client-browser", accountBinding })), { status: 403 });
  const results = await collect(worker.run(input));
  assert.equal(results.at(-1)?.type, "completed");
  assert.equal(results.find(e => e.type === "started")?.sessionId, "owned-thread");
  for (const changes of [{ profileId: "hidden" }, { vpsWorkspace: "other" }, { workspaceMode: "local-bridge" },
    { permissionMode: "default" }, { accountBinding: undefined }, { accountBinding: { ...accountBinding, revision: randomUUID() } }])
    await assert.rejects(collect(client.run({ ...input, ...changes } as RunChatRequest)));
  state.auth = "unknown";
  await assert.rejects(collect(client.run(input)), { code: "CLI_UNAVAILABLE" });
  state.auth = "expired";
  await assert.rejects(collect(client.run(input)), { code: "CLI_AUTH_EXPIRED" });
  assert.equal(state.accounts, 1);
  assert.equal(state.logins, 0);
});

test("22 · an account and a paired API role can coexist without taking over another grant", async t => {
  const { client, connect, input, state, gateway, admin } = await fixture(t);
  const slot = (await client.codexApi("create", { baseUrl: "https://example.test/v1", apiKey: randomUUID(),
    model: "fixture", profile: "pool" })).slot!;
  const other = await connect();
  assert.deepEqual((await other.listProfiles()).profiles.map(p => p.id), ["account"]);
  const apiInput = { ...input, profileId: slot.profile, accountBinding: undefined, apiBinding: slot };
  await assert.rejects(collect(other.run(apiInput)), { status: 403 });
  await assert.rejects(collect(other.run({ ...input, profileId: slot.profile })), { status: 403 });
  await assert.rejects(other.createProfile("pool", "codex"), { status: 403 });
  assert.equal((await collect(client.run(apiInput))).at(-1)?.type, "completed");
  assert.equal((await collect(client.run(input))).at(-1)?.type, "completed");
  const p = await gateway.profiles.get("account");
  await writeFile(join(p.home, ".codex", "auth.json"), "{}");
  await assert.rejects(collect(client.run(input)), { code: "BINDING_CHANGED" });
  await admin.deleteProfile("account");
  await admin.createProfile("account", "codex");
  await assert.rejects(collect(client.run(input)), { code: "BINDING_CHANGED" });
  assert.deepEqual([state.accounts, state.api], [1, 1]);
});

test("22 · a blank or omitted API URL selects only the approved official root and never carries a key across addresses", async t => {
  const { client } = await fixture(t);
  const official = "https://api.openai.com/v1";
  for (const baseUrl of [undefined, ""]) {
    const profile = baseUrl === undefined ? "default-url" : "empty-url";
    const draft = { profile, model: "fixture", apiKey: randomUUID(), baseUrl };
    const created = (await client.codexApi("create", draft)).slot!;
    assert.equal(created.baseUrl, official);
    const same = (await client.codexApi("update", { ...created, baseUrl })).slot!;
    assert.equal(same.baseUrl, official);
    const custom = (await client.codexApi("update", { ...same, baseUrl: "https://example.test/v1", apiKey: randomUUID() })).slot!;
    for (const action of ["update", "models", "test"] as const)
      await assert.rejects(client.codexApi(action, { ...custom, baseUrl }), { code: "API_KEY_REQUIRED" });
    const restored = (await client.codexApi("update", { ...custom, baseUrl, apiKey: randomUUID() })).slot!;
    assert.equal(restored.baseUrl, official);
  }
});

const callbackUrl = "http://localhost:1455/auth/callback?code=fixture&state=valid";
test("22 · direct browser login is bound to the account, caller, state and one callback, without a viewer", async t => {
  const { client, admin, connect, accountBinding, finish, state } = await fixture(t);
  const other = await connect();
  assert.ok((await client.info()).capabilities?.includes("client-browser-login-v1"));
  await assert.rejects(client.createProfile("forbidden", "codex"), { status: 403 });
  await assert.rejects(client.createProfile("new-slot", "claude-code"), { status: 403 });
  await client.createProfile("new-slot", "codex");
  await assert.rejects(client.startBrowser({ profileId: "account" }), { status: 403 });
  await assert.rejects(client.logout("account"), { status: 403 });
  await assert.rejects(collect(client.login("account", { mode: "client-proxy" })), { status: 403 });
  await assert.rejects(collect(client.login("account", { mode: "client-browser",
    accountBinding: { ...accountBinding, instanceId: "changed" } })), { code: "BINDING_CHANGED" });
  const stream = client.login("account", { mode: "client-browser", accountBinding })[Symbol.asyncIterator]();
  assert.equal((await stream.next()).value.type, "waiting");
  const link = (await stream.next()).value;
  assert.equal(link.type, "auth_url");
  assert.equal(link.url, state.url);
  assert.ok(link.loginId);
  const data = { callbackUrl, loginId: link.loginId };
  for (const stranger of [other, admin]) await assert.rejects(stranger.submitLoginCallback("account", data), { status: 403 });
  await assert.rejects(client.submitLoginCallback("new-slot", data), { status: 403 });
  await assert.rejects(client.submitLoginCallback("account", { ...data, loginId: randomUUID() }), { code: "LOGIN_NOT_ACTIVE" });
  for (const url of [callbackUrl + "&state=extra", callbackUrl.replace("valid", "other"), callbackUrl + "&code=second",
    callbackUrl + "&error=denied", callbackUrl + "&access_token=sample", callbackUrl + "#", callbackUrl.replace("fixture", "%00"),
    callbackUrl.replace("localhost", "127.0.0.1"), callbackUrl.replace("1455", "1456")])
    await assert.rejects(client.submitLoginCallback("account", { ...data, callbackUrl: url }), { code: "INVALID_LOGIN_CALLBACK" });
  assert.equal(state.callbacks, 0);
  await client.submitLoginCallback("account", data);
  await assert.rejects(client.submitLoginCallback("account", data), { code: "LOGIN_CALLBACK_USED" });
  finish.resolve();
  assert.equal((await stream.next()).value.type, "succeeded");
  assert.equal(state.callbacks, 1);
  assert.equal(state.logins, 1);
  await assert.rejects(client.submitLoginCallback("account", data));
});

test("22 · a non-official URL, disconnect or revocation cannot leave a login callback active", async t => {
  const { client, connect, state, accountBinding } = await fixture(t);
  const login = { mode: "client-browser", accountBinding } as const;
  const url = state.url;
  for (const invalid of [url.replace("auth.openai.com", "auth.openai.com.example.test"), url + "&refresh_token=sample",
    url.replace("oauth/authorize", "other"), url + "&state=extra", url.replace("&state=valid", "")]) {
    state.url = invalid;
    const bad = await collect(client.login("account", login));
    assert.equal(bad.at(-1)?.type, "failed");
    assert.equal(bad.some(e => e.type === "auth_url"), false);
  }
  state.url = url;
  for (const revoke of [false, true]) {
    const caller = await connect();
    const ctrl = new AbortController();
    const stream = caller.login("account", login, ctrl.signal)[Symbol.asyncIterator]();
    await stream.next();
    const event = (await stream.next()).value;
    assert.ok(event.loginId);
    const stopped = state.stopped;
    if (revoke) await caller.revokeSelf();
    else ctrl.abort();
    for (let i = 0; i < 100 && state.stopped === stopped; i++) await delay(20);
    assert.equal(state.stopped, stopped + 1);
    await assert.rejects(caller.submitLoginCallback("account", { callbackUrl, loginId: event.loginId }));
  }
  assert.equal(state.callbacks, 0);
});

test("22 · isolated OAuth replaces only verified staged credentials, keeps the original on failure and removes staging",
  { skip: process.platform !== "linux", timeout: 15000 }, async t => {
  const store = await ProfileStore.open(await scratch(t));
  await store.create("owned", "codex");
  const profile = await store.get("owned");
  const destination = join(profile.home, ".codex", "auth.json");
  const runtime = { executable: "/opt/fixture", check: async () => {},
    info: { cli: "codex", available: true, images: true, version: "0.178.0" } } as const;
  const unavailable = await isolatedAccounts(runtime, true, mockExecutor(() => 1));
  assert.equal(unavailable.canLogin, false);
  assert.equal(unavailable.canRun, true);
  const synthetic = () => JSON.stringify({ auth_mode: "chatgpt",
    tokens: { account_id: randomUUID(), access_token: randomUUID(), refresh_token: randomUUID() } });
  for (const scenario of ["missing-callback", "bad-status", "changed", "success"]) {
    const previous = synthetic(), next = synthetic(), concurrent = synthetic();
    await writeFile(destination, previous, { mode: 0o600 });
    const original = await currentBinding(profile);
    const delivered = deferred();
    let callback: Promise<void> | undefined;
    const endpoint = createServer((req, res) => {
      assert.equal(req.url, "/auth/callback?state=state&code=sample");
      res.writeHead(200).end();
      delivered.resolve();
    });
    endpoint.listen(0, "127.0.0.1");
    await once(endpoint, "listening");
    const port = (endpoint.address() as AddressInfo).port;
    const redirect = "http://localhost:" + port + "/auth/callback";
    const url = "https://auth.openai.com/oauth/authorize?redirect_uri=" + encodeURIComponent(redirect) + "&state=state";
    let stage: string | undefined;
    const host = await isolatedAccounts(runtime, false, mockExecutor(async command => {
      assert.equal(command.bin, BWRAP);
      assert.equal(command.env.VAG_TOKEN, undefined);
      assert.ok(!command.args.includes(profile.home));
      if (command.args.includes("/usr/bin/true")) return 0;
      if (command.args.at(-1) === "status") {
        assert.ok(command.args.includes(join(stage!, "auth.json")));
        command.onOutput?.("stderr", scenario === "bad-status" ? "Not logged in" : "Logged in using ChatGPT");
        return 0;
      }
      stage = command.args[command.args.indexOf(HOME + "/.codex") - 1];
      assert.ok(stage?.startsWith(join(profile.tmp, "run-login-")));
      await writeFile(join(stage!, "auth.json"), next);
      command.onOutput?.("stdout", url + "\n");
      if (scenario !== "missing-callback") await delivered.promise;
      if (scenario === "changed") await writeFile(destination, concurrent);
      return 0;
    }));
    try {
      const login = host.startLogin(profile, { mode: "client-browser", signal: AbortSignal.timeout(5000), emit() {},
        onAuthUrl(link, spec, submit) {
          assert.equal(link, url);
          assert.equal(spec.kind, "loopback");
          if (scenario !== "missing-callback") callback = submit({ callbackUrl: redirect + "?state=state&code=sample" });
        } });
      if (scenario === "success") assert.equal((await login).status, "authenticated");
      else await assert.rejects(login, { code: scenario === "changed" ? "BINDING_CHANGED" :
        scenario === "bad-status" ? "CLI_LOGIN_FAILED" : "CLI_AUTH_EXPIRED" });
      await callback;
      assert.equal(await readFile(destination, "utf8"), scenario === "success" ? next : scenario === "changed" ? concurrent : previous);
      assert.equal((await stat(destination)).mode & 0o777, 0o600);
      assert.equal((await currentBinding(profile)).revision === original.revision, ["missing-callback", "bad-status"].includes(scenario));
      assert.deepEqual(await readdir(profile.tmp), []);
    } finally {
      delivered.resolve();
      endpoint.closeAllConnections();
      endpoint.close();
    }
  }
});
