// Run after npm run build with VAG_TEST_CODEX_BIN set to a supported native Linux binary.
// Both credentials are synthetic. The service's only upstream is a loopback fixture.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import * as zlib from "node:zlib";
import { VagClient } from "../dist/client.js";
const binary = process.env.VAG_TEST_CODEX_BIN;
assert.ok(process.platform === "linux" && binary);
const bundle = resolve("dist/vag.mjs");
const root = await mkdtemp(join(tmpdir(), "v22-"));
const home = join(root, "data"), project = join(root, "client"), remote = join(home, "workspaces", "demo");
const model = "gpt-6.2-sol", apiKey = randomUUID();
const accountId = randomUUID();
const jwt = [JSON.stringify({ alg: "none" }), JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 600,
  sub: "mock-only" }), randomUUID()].map(s => Buffer.from(s).toString("base64url")).join(".");
const creds = { auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { account_id: accountId,
  id_token: jwt, access_token: jwt, refresh_token: randomUUID() }, last_refresh: new Date().toISOString() };
const hash = text => createHash("sha256").update(text).digest("hex");
const calls = [];
let tool, output, failure, hanging = false, needsApproval = false;
const provider = createServer(async (req, res) => {
  try {
    assert.equal(req.url, "/v1/responses");
    const account = req.headers.authorization === "Bearer " + jwt;
    assert.ok(account ? req.headers["chatgpt-account-id"] === accountId : req.headers.authorization === "Bearer " + apiKey);
    const parts = [];
    for await (const part of req) parts.push(part);
    const bytes = Buffer.concat(parts);
    const raw = (req.headers["content-encoding"] === "zstd" ? zlib.zstdDecompressSync(bytes) : bytes).toString();
    assert.ok(!raw.includes(apiKey) && !raw.includes(jwt) && !raw.includes(creds.tokens.refresh_token));
    calls.push(account ? "account" : "api");
    if (hanging) return;
    const payload = JSON.parse(raw);
    const id = String(calls.length);
    let item = { id: "msg_" + id, type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: "OK", annotations: [] }] };
    if (tool) {
      const command = tool;
      tool = undefined;
      const args = { cmd: command, ...(needsApproval && { sandbox_permissions: "require_escalated",
        justification: "Ask before the fixture write" }) };
      item = { type: "function_call", name: "exec_command", arguments: JSON.stringify(args), call_id: "call_" + id, id: "fc_" + id };
    } else {
      output = payload.input.findLast(i => i.type === "function_call_output")?.output;
    }
    const response = { id: "resp_" + id, model, object: "response", created_at: Math.floor(Date.now() / 1000),
      output: [], status: "in_progress" };
    const events = [
      { type: "response.created", response },
      { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress",
        ...(item.type === "message" ? { content: [] } : {}) } },
      ...(item.type === "message" ? [{ type: "response.output_text.delta", item_id: item.id, output_index: 0,
        content_index: 0, delta: "OK" }] : []),
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { ...response, output: [item], status: "completed",
        usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } } },
    ];
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const [sequence_number, event] of events.entries())
      res.write("event: " + event.type + "\ndata: " + JSON.stringify({ ...event, sequence_number }) + "\n\n");
    res.end();
  } catch (e) { failure = e; res.writeHead(500).end(); }
});
provider.listen(0, "127.0.0.1");
await once(provider, "listening");
const baseUrl = "http://127.0.0.1:" + provider.address().port + "/v1";
const env = { PATH: "/usr/bin:/bin", HOME: root, TMPDIR: root, LANG: "C.UTF-8", VAG_HOME: home,
  VAG_TOKEN: randomUUID(), VAG_MIN_RUN_INTERVAL_MS: "0", VAG_CLIENT_CODEX_BIN: join(root, "codex-entry"),
  VAG_CLIENT_ACCOUNT_ROLES: "on", VAG_CLIENT_CODEX_NATIVE: "on", VAG_CLIENT_CODEX_API_URLS: baseUrl,
  VAG_CLIENT_PROFILES: "login,another", VAG_CLIENT_WORKSPACES: "demo" };
const preload = join(root, "local-only.mjs");
const logs = [], processes = new Set();
const signal = AbortSignal.timeout(105000);
function launch(bin, args, cwd, env, stdin = "ignore") {
  const child = spawn(bin, args, { cwd, env, stdio: [stdin, "pipe", "pipe"], signal });
  processes.add(child);
  child.once("close", () => processes.delete(child));
  child.on("error", () => {});
  return child;
}
async function stop(child) {
  if (!processes.has(child)) return;
  const closed = once(child, "close");
  child.kill();
  const timer = setTimeout(() => child.kill("SIGKILL"), 6000);
  try { await closed; } finally { clearTimeout(timer); }
}
let endpoint;
async function serve() {
  const child = launch(process.execPath, ["--import", pathToFileURL(preload).href, bundle, "serve", "--port", "0"], root, env);
  child.stderr.on("data", chunk => logs.push(String(chunk)));
  const lines = createInterface({ input: child.stdout });
  const [line] = await Promise.race([once(lines, "line"), once(child, "exit").then(() => []), delay(30000, [], { ref: false })]);
  endpoint = line?.match(/^VAG listening on (http:\/\/127\.0\.0\.1:\d+)$/)?.[1];
  assert.ok(endpoint, "Gateway did not start");
  return child;
}
async function pair(scopes = ["node:read", "runs:use", "profiles:manage", "profiles:api", "native:use"], expected = scopes) {
  const response = spawnSync(process.execPath, [bundle, "client", "pair", "--stdio"], { env, cwd: root,
    input: JSON.stringify({ version: 1, clientId: randomUUID(), requestId: randomUUID(), label: "VAG smoke", scopes }),
    encoding: "utf8", timeout: 12000 });
  assert.equal(response.status, 0);
  const grant = JSON.parse(response.stdout);
  assert.deepEqual(grant.scopes, expected);
  const client = new VagClient({ baseUrl: endpoint, token: grant.token });
  await client.activateClient(grant);
  return { client, grant };
}
async function collect(stream) {
  const results = [];
  for await (const event of stream) results.push(event);
  if (failure) throw failure;
  assert.ok(![apiKey, jwt, creds.tokens.refresh_token].some(key => JSON.stringify(results).includes(key)));
  return results;
}
try {
  await mkdir(project, { mode: 0o700 });
  await symlink(binary, env.VAG_CLIENT_CODEX_BIN);
  await mkdir(remote, { recursive: true, mode: 0o700 });
  await writeFile(join(project, "same.txt"), "client");
  await writeFile(join(remote, "same.txt"), "remote");
  await writeFile(join(project, "smoke.test.cjs"), [
    'const assert = require("node:assert/strict");',
    'const test = require("node:test");',
    'test("workspace marker", () => assert.equal(require("node:fs").readFileSync("same.txt", "utf8"), "edited"));',
  ].join("\n"));
  await writeFile(preload, 'const original=globalThis.fetch;globalThis.fetch=(url,options)=>{' +
    'const target=' + JSON.stringify(baseUrl + "/responses") + ';' +
    'if(url!==target && url!=="https://chatgpt.com/backend-api/codex/responses")throw Error("Non-fixture upstream");' +
    'return original(target,options)}');
  let server = await serve();
  const { client, grant } = await pair();
  const { client: other } = await pair();
  const { client: reader } = await pair(["node:read"]);
  assert.deepEqual((await reader.info()).capabilities, ["client-pairing-v1"]);
  const { adapters, bootId, nodeId } = await client.nativeCapabilities();
  for (const part of ["role", "executor"]) {
    const adapter = adapters.find(a => a.cli === "codex" && a.remotePart === part);
    assert.deepEqual(adapter.permissions, ["plan", "default", "auto"]);
    const expected = part === "role" ? ["api-revision", "account-revision", "workspace-root-sha256"] : ["workspace-mount-v1"];
    assert.ok(expected.every(feature => adapter.features.includes(feature)));
  }
  assert.ok(adapters.filter(a => a.cli !== "codex").every(a => !a.available));
  console.log("PASS paired native channel negotiation", adapters[0].cliVersion);
  // Opening a URL is deliberately outside this test. Cancel after receiving
  // the real CLI link and check the staging area before any account is used.
  if (process.env.VAG_TEST_OFFLINE_LOGIN === "1") {
    await client.createProfile("another", "codex");
    const binding = (await client.listProfiles()).profiles.find(p => p.id === "another").accountBinding;
    const login = new AbortController();
    const it = client.login("another", { mode: "client-browser", accountBinding: binding },
      AbortSignal.any([login.signal, AbortSignal.timeout(9000)]))[Symbol.asyncIterator]();
    assert.equal((await it.next()).value.type, "waiting");
    const event = (await it.next()).value;
    assert.equal(event.type, "auth_url");
    assert.equal(new URL(event.url).origin, "https://auth.openai.com");
    assert.ok(event.loginId && event.callback.kind === "loopback");
    login.abort();
    await it.next().catch(() => {});
    for (let i = 0; i < 150 && (await client.listProfiles()).profiles.find(p => p.id === "another").busy; i++) await delay(40);
    const after = (await client.listProfiles()).profiles.find(p => p.id === "another");
    assert.equal(after.busy, false);
    assert.deepEqual(after.accountBinding, binding);
    assert.ok(!logs.join("").includes(event.url));
    console.log("PASS offline official CLI auth_url and cancellation without a browser");
  }
  await client.createProfile("login", "codex");
  const file = join(home, "profiles", "login", "home", ".codex", "auth.json");
  await writeFile(file, JSON.stringify(creds), { mode: 0o600 });
  const { accountBinding } = (await client.listProfiles()).profiles.find(p => p.id === "login");
  assert.equal((await client.authStatus("login")).status, "authenticated");
  const run = { profileId: "login", accountBinding, workspaceMode: "vps-workspace", vpsWorkspace: "demo",
    permissionMode: "plan", model, message: "Reply OK", timeoutSec: 25 };
  const first = (await collect(client.run(run))).at(-1);
  assert.equal(first.type, "completed");
  assert.ok(first.sessionId);
  assert.equal((await collect(client.run({ ...run, sessionId: first.sessionId }))).at(-1).type, "completed");
  assert.equal((await collect(other.run({ ...run, sessionId: first.sessionId }))).at(-1).code, "CLI_SESSION_NOT_FOUND");
  assert.deepEqual(calls, ["account", "account"]);
  console.log("PASS standard paired account, CLI status, isolated run, same-grant resume and cross-grant rejection");
  const { slot } = await client.codexApi("create", { baseUrl, apiKey, profile: "pool", model });
  const base = { version: 1, nodeId, bootId, runId: randomUUID(), bindingId: randomUUID(), cli: "codex",
    remotePart: "role", transport: "codex-exec-ws", permissionMode: "default", timeoutSec: 25,
    workspaceKey: randomUUID(), workspaceRootDigest: hash(pathToFileURL(project).href) };
  const api = { ...base, profileId: "pool", profileInstanceId: slot.instanceId, apiRevision: slot.revision };
  const account = { ...base, profileId: "login", profileInstanceId: accountBinding.instanceId,
    accountRevision: accountBinding.revision };
  await assert.rejects(other.prepareNative(api), { status: 403 });
  await assert.rejects(client.prepareNative({ ...api, apiRevision: randomUUID() }), { code: "API_CHANGED" });
  await assert.rejects(client.prepareNative({ ...account, accountRevision: randomUUID() }), { code: "BINDING_CHANGED" });
  await assert.rejects(client.prepareNative({ ...api, workspaceRootDigest: undefined }), { code: "BINDING_CHANGED" });
  async function native(request, action = "finish", actor = client) {
    const execAuth = randomBytes(32).toString("base64url");
    const exe = launch(binary, ["exec-server", "--listen", "ws://127.0.0.1:0", "--ws-auth", "capability-token",
      "--ws-token-sha256", hash(execAuth)], project, { HOME: project, PATH: "/usr/bin:/bin", LANG: "C.UTF-8" });
    let channel, ws;
    try {
      const port = await new Promise((resolve, reject) => {
        exe.once("exit", () => reject(Error("No executor")));
        for (const source of [exe.stdout, exe.stderr]) source.on("data", chunk => {
          const match = String(chunk).match(/ws:\/\/127\.0\.0\.1:(\d+)/);
          if (match) resolve(Number(match[1]));
        });
      });
      const lease = await actor.prepareNative({ ...request, runId: randomUUID() });
      channel = await actor.openNativeChannel(lease, signal);
      ws = connect(port, "127.0.0.1");
      ws.on("error", () => channel.destroy());
      channel.pipe(ws).pipe(channel);
      const events = [];
      for await (const event of actor.startNative(lease, { message: "Only use the test fixture.", model, execAuth }, signal)) {
        events.push(event);
        if (event.type === "approval") await actor.replyNative(lease, { requestId: event.requestId,
          decision: action === "deny" ? "deny" : "approve" });
        if (event.type === "started" && action === "cancel") await actor.nativeControl(lease, "cancel");
        if (event.type === "started" && action === "disconnect") channel.destroy();
      }
      if (failure) throw failure;
      const status = await actor.nativeStatus(lease.runId);
      assert.ok(status.cleanupConfirmed);
      assert.ok(![execAuth, apiKey, jwt].some(key => JSON.stringify(events).includes(key)));
      console.log("native", request.profileId, events.map(e => e.type).join(","), status.reason ?? "");
      if (action === "approve" || action === "deny")
        assert.ok(events.some(e => e.type === "approval"), "Expected a real approval request");
      return events.at(-1);
    } finally { channel?.destroy(); ws?.destroy(); await stop(exe); }
  }
  assert.equal((await native({ ...api, workspaceRootDigest: hash("another") })).reason, "BINDING_CHANGED");
  assert.equal(calls.length, 2);
  tool = "cat same.txt && pwd";
  assert.equal((await native({ ...account, permissionMode: "plan" })).type, "completed");
  assert.equal(calls.at(-1), "account");
  assert.match(String(output), /Process exited with code 0\b/);
  assert.ok(String(output).includes("client") && String(output).includes(project));
  assert.equal(await readFile(join(project, "same.txt"), "utf8"), "client");
  needsApproval = true;
  tool = 'node --test --test-reporter=tap smoke.test.cjs >/dev/null 2>&1; before=$?; ' +
    'test "$before" = 1 && echo before=$before && cat same.txt && printf edited > same.txt && pwd && ' +
    'node --test --test-reporter=tap smoke.test.cjs';
  assert.equal((await native(api, "approve")).type, "completed");
  assert.match(String(output), /Process exited with code 0\b/);
  assert.match(String(output), /before=1\b/);
  assert.match(String(output), /# pass 1\b/);
  assert.ok(String(output).includes("client") && String(output).includes(project));
  assert.equal(await readFile(join(project, "same.txt"), "utf8"), "edited");
  assert.equal(await readFile(join(remote, "same.txt"), "utf8"), "remote");
  assert.deepEqual(calls.slice(-2), ["api", "api"]);
  console.log("PASS account read, failed project test, explicit approval, target-only edit and passing retest");
  tool = "printf denied > same.txt";
  assert.equal((await native(api, "deny")).type, "failed");
  assert.equal(await readFile(join(project, "same.txt"), "utf8"), "edited");
  needsApproval = false;
  hanging = true;
  assert.equal((await native(api, "cancel")).type, "aborted");
  assert.equal((await native(api, "disconnect")).reason, "CHANNEL_LOST");
  hanging = false;
  assert.equal((await client.listProfiles()).profiles.some(p => p.busy), false);
  // Reverse direction: a separate, local app-server talks to the paired,
  // credential-free VAG executor. Only the mounted remote project may change.
  const reverse = async () => {
    const secret = randomBytes(32).toString("base64url");
    const lease = await client.prepareNative({ version: 1, nodeId, bootId, runId: randomUUID(),
      bindingId: randomUUID(), cli: "codex", remotePart: "executor", transport: "codex-exec-ws",
      permissionMode: "auto", timeoutSec: 30, vpsWorkspace: "demo", execAuthDigest: hash(secret) });
    const channel = await client.openNativeChannel(lease, signal);
    const events = client.startNative(lease, {}, signal);
    assert.equal((await events.next()).value.type, "ready");
    const bridge = createTcpServer(s => {
      bridge.close();
      s.on("error", () => channel.destroy());
      s.pipe(channel).pipe(s);
    });
    bridge.listen(0, "127.0.0.1");
    await once(bridge, "listening");
    const dir = join(root, "local-role");
    await mkdir(dir);
    const app = launch(binary, ["app-server", "--listen", "stdio://", "-c", 'model_provider="fixture"',
      "-c", 'model_providers.fixture.name="Fixture"', "-c", "model_providers.fixture.base_url=" + JSON.stringify(baseUrl),
      "-c", 'model_providers.fixture.wire_api="responses"', "-c", 'model_providers.fixture.env_key="FIXTURE"',
      "-c", "model_providers.fixture.supports_websockets=false", "-c", "sandbox_workspace_write.exclude_slash_tmp=true",
      "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true"], dir,
      { HOME: dir, PATH: "/usr/bin:/bin", LANG: "C.UTF-8", FIXTURE: apiKey }, "pipe");
    app.stdin.on("error", () => {});
    app.stderr.resume();
    const stream = createInterface({ input: app.stdout })[Symbol.asyncIterator]();
    let seq = 0;
    const receive = async () => {
      const line = await stream.next();
      if (line.done) throw Error("App server exited");
      return JSON.parse(line.value);
    };
    const send = msg => app.stdin.write(JSON.stringify(msg) + "\n");
    async function rpc(method, params) {
      const id = ++seq;
      send({ method, params, id });
      for (;;) {
        const msg = await receive();
        if (msg.id !== id) continue;
        assert.ok(!msg.error, "RPC failed: " + method);
        return msg.result;
      }
    }
    try {
      await rpc("initialize", { clientInfo: { name: "fixture", version: "1" }, capabilities: { experimentalApi: true } });
      send({ method: "initialized" });
      const environmentId = lease.leaseId;
      await rpc("environment/add", { environmentId, authBearerToken: secret,
        execServerUrl: "ws://127.0.0.1:" + bridge.address().port });
      assert.equal((await rpc("environment/info", { environmentId })).cwd, "file:///workspace");
      const cwd = "/workspace", runtimeWorkspaceRoots = [cwd], environments = [{ environmentId, cwd, runtimeWorkspaceRoots }];
      const thread = await rpc("thread/start", { cwd, runtimeWorkspaceRoots, environments, sandbox: "workspace-write",
        approvalPolicy: "never", ephemeral: true, model });
      assert.equal(thread.cwd, cwd);
      assert.deepEqual(thread.runtimeWorkspaceRoots, [cwd]);
      assert.equal(thread.sandbox.type, "workspaceWrite");
      tool = "test -z \"$FIXTURE$VAG_TOKEN$VAG_RUN_TICKET\" && test ! -e " + JSON.stringify(file) +
        " && test ! -e /home/agent/.codex/auth.json && cat same.txt && printf reverse > same.txt && pwd";
      const { turn } = await rpc("turn/start", { threadId: thread.thread.id, environments, runtimeWorkspaceRoots,
        input: [{ type: "text", text: "Use the fixture", text_elements: [] }], approvalPolicy: "never", sandboxPolicy: thread.sandbox });
      for (;;) {
        const msg = await receive();
        if (msg.method !== "turn/completed") continue;
        assert.equal(msg.params.turn.id, turn.id);
        assert.equal(msg.params.turn.status, "completed");
        break;
      }
      if (failure) throw failure;
      assert.match(String(output), /Process exited with code 0\b/);
      assert.ok(String(output).includes("remote") && String(output).includes("/workspace"));
      assert.equal(await readFile(join(project, "same.txt"), "utf8"), "edited");
      assert.equal(await readFile(join(remote, "same.txt"), "utf8"), "reverse");
      assert.equal((await client.nativeControl(lease, "release")).state, "released");
      assert.equal((await events.next()).value.type, "released");
      assert.equal((await client.nativeStatus(lease.runId)).cleanupConfirmed, true);
      console.log("PASS reverse direction, credential-free remote executor, workspace-only write and release");
    } finally {
      if (bridge.listening) bridge.close();
      channel.destroy();
      await stop(app);
    }
  };
  await reverse();
  const rotated = (await client.codexApi("update", { ...slot, apiKey: randomUUID() })).slot;
  assert.notEqual(rotated.revision, slot.revision);
  await assert.rejects(client.prepareNative(api), { code: "API_CHANGED" });
  await stop(server);
  server = await serve();
  const restored = new VagClient({ baseUrl: endpoint, token: grant.token });
  const nextBoot = (await restored.nativeCapabilities()).bootId;
  assert.notEqual(nextBoot, bootId);
  await assert.rejects(restored.prepareNative(account), { code: "BINDING_CHANGED" });
  assert.equal((await collect(restored.run({ ...run, sessionId: first.sessionId }))).at(-1).type, "completed");
  const beforeChange = calls.length;
  await writeFile(file, JSON.stringify({ ...creds, last_refresh: new Date().toISOString() }));
  await assert.rejects(collect(restored.run(run)), { code: "BINDING_CHANGED" });
  await assert.rejects(restored.prepareNative({ ...account, bootId: nextBoot }), { code: "BINDING_CHANGED" });
  const changed = (await restored.listProfiles()).profiles.find(p => p.id === "login").accountBinding;
  assert.notEqual(changed.revision, accountBinding.revision);
  const stale = await collect(restored.run({ ...run, accountBinding: changed, sessionId: first.sessionId }));
  assert.equal(stale.at(-1).code, "CLI_SESSION_NOT_FOUND");
  await unlink(env.VAG_CLIENT_CODEX_BIN);
  await symlink(process.execPath, env.VAG_CLIENT_CODEX_BIN);
  assert.ok((await restored.nativeCapabilities()).adapters.every(a => !a.available));
  assert.equal((await restored.authStatus("login")).status, "unknown");
  await assert.rejects(collect(restored.run({ ...run, accountBinding: changed })), { code: "CLI_UNAVAILABLE" });
  assert.equal(calls.length, beforeChange);
  console.log("PASS same-grant restart, stale boot and account generation, changed CLI disables native use");
  await restored.revokeSelf();
  await assert.rejects(restored.info(), { status: 401 });
  await stop(server);
  // The role-only setup must work without a remote project or login management.
  await unlink(env.VAG_CLIENT_CODEX_BIN);
  await symlink(binary, env.VAG_CLIENT_CODEX_BIN);
  delete env.VAG_CLIENT_WORKSPACES;
  server = await serve();
  const { client: roleOnly } = await pair(["node:read", "runs:use", "native:use"]);
  assert.deepEqual(await roleOnly.workspaces(), { workspaces: [] });
  const roleCaps = await roleOnly.nativeCapabilities();
  assert.deepEqual(roleCaps.adapters.filter(a => a.available).map(a => a.remotePart), ["role"]);
  assert.ok(!(await roleOnly.info()).capabilities.includes("client-browser-login-v1"));
  await assert.rejects(collect(roleOnly.run({ ...run, accountBinding: changed })), { status: 403 });
  tool = "cat same.txt && pwd";
  const localOnly = { ...account, bootId: roleCaps.bootId, accountRevision: changed.revision, permissionMode: "plan" };
  assert.equal((await native(localOnly, "finish", roleOnly)).type, "completed");
  assert.ok(String(output).includes("edited") && String(output).includes(project));
  await stop(server);
  // A script in place of the trusted ELF must withdraw every optional scope.
  env.VAG_CLIENT_CODEX_BIN = preload;
  server = await serve();
  const { client: fallback } = await pair(undefined, ["node:read"]);
  assert.deepEqual((await fallback.info()).capabilities, ["client-pairing-v1"]);
  await assert.rejects(fallback.nativeCapabilities(), { code: "CAPABILITY_UNAVAILABLE" });
  await stop(server);
  console.log("PASS role-only node without a remote project, untrusted entry falls back to read-only pairing");
  assert.ok(![jwt, apiKey, grant.token].some(key => logs.join("").includes(key)));
  console.log("PASS real app-server and exec-server, fake account and API, workspace change, stop, rotation, revoke");
} finally {
  await Promise.all([...processes].map(stop));
  provider.closeAllConnections();
  provider.close();
  await rm(root, { recursive: true, force: true });
}
