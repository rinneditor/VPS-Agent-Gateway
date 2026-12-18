import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { VagClient } from "../src/sdk/client.js";
import type { ApiSlot, ClientScope, RunChatRequest } from "../src/sdk/protocol.js";
import { apiBase } from "../src/security/codex-api.js";
import { Grants } from "../src/security/grants.js";
import { startGateway } from "../src/server/server.js";
import { createRunners } from "../src/runners/index.js";
import type { ApiHost } from "../src/server/api-roles.js";
import { collect, deferred, mockExecutor, scratch } from "./fixtures.js";

const apiScopes: ClientScope[] = ["node:read", "runs:use", "profiles:api"];
const binding = ({ instanceId, revision }: ApiSlot) => ({ instanceId, revision });

async function fixture(t: TestContext) {
  const home = await scratch(t);
  const secret = randomUUID(), rotated = randomUUID();
  const requests: string[] = [];
  const provider = createServer((req, res) => {
    requests.push(req.url!);
    if (![secret, rotated].some(key => req.headers.authorization === "Bearer " + key)) {
      res.writeHead(401).end(); return;
    }
    if (req.url === "/v1/models") {
      res.end(JSON.stringify({ data: [{ id: "fixture" }, { id: "fixture" },
        { id: req.headers.authorization!.slice(7) }, { id: "bad id" }] }));
    } else if (req.url === "/v1/responses") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end('data: {"type":"response.completed"}\n\n');
    } else res.writeHead(302, { Location: "/v1/models" }).end();
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const url = "http://127.0.0.1:" + (provider.address() as AddressInfo).port + "/v1";
  const config = { baseUrl: url, apiKey: secret, model: "fixture" };
  const gates = { open: deferred(), started: deferred() };
  const log: string[] = [];
  const grants = new Grants(join(home, "clients"), join(home, "outside", "checkpoint"), apiScopes);
  const host: ApiHost = {
    bases: new Set([url, url + "/other"]),
    info: { cli: "codex", version: "0.177.4", available: true, images: true },
    async run(profile, input, ctx) {
      assert.equal(profile.cli, "codex");
      assert.equal(ctx.cwd, join(home, "workspaces", "demo"));
      if (input.message === "hold") {
        gates.started.resolve();
        await Promise.race([gates.open.promise, once(ctx.signal, "abort")]);
      }
      ctx.sink.emit({ type: "text_delta", delta: "OK" });
    },
  };
  const runners = createRunners({ probeHome: home, execute: mockExecutor(() => 0) });
  const boot = async () => startGateway({
    home, token: randomUUID(), port: 0, clients: { grants, profiles: [], workspaces: ["demo"] },
    apiHost: host, runners, log: line => log.push(line), guard: { minRunIntervalMs: 0 },
  });
  let gateway = await boot();
  t.after(async () => { gates.open.resolve(); await gateway.close(); });
  await mkdir(join(home, "workspaces", "demo"));
  const clientFor = (token: string) => new VagClient({ token, baseUrl: "http://127.0.0.1:" + gateway.address.port });
  async function connect(scopes = apiScopes) {
    const grant = grants.pair({ version: 1, requestId: randomUUID(), clientId: randomUUID(), label: "test", scopes });
    const client = clientFor(grant.token);
    await client.activateClient(grant);
    return { client, reconnect: () => clientFor(grant.token) };
  }
  const first = await connect();
  async function restart() {
    await gateway.close();
    gateway = await boot();
    return first.reconnect();
  }
  const client = first.client;
  const create = async () => (await client.codexApi("create", { ...config, profile: "pool" })).slot!;
  const run = (slot: ApiSlot): RunChatRequest => ({ profileId: slot.profile, message: "OK", workspaceMode: "vps-workspace",
    vpsWorkspace: "demo", permissionMode: "plan", apiBinding: binding(slot) });
  return { home, client, connect, config, create, rotated, requests, run, restart, log, gates };
}

test("API roles · only the complete grant can probe approved remote addresses, never follow redirects", async t => {
  const { client, connect, config, requests, log } = await fixture(t);
  assert.ok((await client.info()).capabilities?.includes("codex-api-roles-v1"));
  for (const skip of apiScopes) {
    const limited = (await connect(apiScopes.filter(s => s !== skip))).client;
    await assert.rejects(limited.codexApi("models", config), { status: 403 });
    if (skip !== "node:read") assert.ok(!(await limited.info()).capabilities?.includes("codex-api-roles-v1"));
  }
  await assert.rejects(client.codexApi("models", { ...config, baseUrl: config.baseUrl + "/unapproved" }), { code: "API_TARGET" });
  for (const baseUrl of [undefined, ""]) {
    for (const action of ["models", "test", "create"] as const)
      await assert.rejects(client.codexApi(action, { ...config, baseUrl }), { code: "API_TARGET" });
  }
  await assert.rejects(client.createProfile("oauth", "codex"), { status: 403 });
  assert.equal(requests.length, 0);
  assert.deepEqual(await client.codexApi("models", config), { models: ["fixture"] });
  assert.deepEqual(requests, ["/v1/models"]);
  await client.codexApi("test", config);
  await assert.rejects(client.codexApi("models", { ...config, baseUrl: config.baseUrl + "/other" }), { code: "API_MODELS" });
  assert.deepEqual(requests, ["/v1/models", "/v1/responses", "/v1/other/models"]);
  assert.ok(!JSON.stringify(log).includes(config.apiKey));
});

test("API roles · owner-only summaries, compare-and-swap edits, preserved key, restart and idle deletion", async t => {
  const { client, connect, config, create, rotated, requests, restart, home } = await fixture(t);
  const slot = await create();
  const other = (await connect()).client;
  assert.equal(requests.length, 0);
  assert.equal(slot.model, config.model);
  assert.deepEqual((await other.listProfiles()).profiles, []);
  assert.deepEqual((await other.info()).profiles, []);
  assert.deepEqual((await client.listProfiles()).profiles[0]?.api, slot);
  assert.ok(!JSON.stringify([slot, await client.listProfiles()]).includes(config.apiKey));
  await assert.rejects(create(), { code: "API_EXISTS" });
  await assert.rejects(other.codexApi("update", { ...slot, apiKey: rotated }), { code: "PAIR_FORBIDDEN" });
  await assert.rejects(other.codexApi("models", slot), { code: "PAIR_FORBIDDEN" });
  await assert.rejects(other.authStatus(slot.profile), { code: "PAIR_FORBIDDEN" });
  await assert.rejects(other.deleteIdleProfile(slot.profile, slot.instanceId), { code: "PAIR_FORBIDDEN" });
  await assert.rejects(client.codexApi("update", { ...slot, baseUrl: config.baseUrl + "/other" }), { code: "API_KEY_REQUIRED" });
  await assert.rejects(client.codexApi("test", { ...slot, baseUrl: config.baseUrl + "/other" }), { code: "API_KEY_REQUIRED" });
  assert.equal(requests.length, 0);
  const edited = (await client.codexApi("update", { ...slot, model: "another" })).slot!;
  assert.notEqual(edited.revision, slot.revision);
  assert.equal(edited.instanceId, slot.instanceId);
  await assert.rejects(client.codexApi("update", slot), { code: "API_CHANGED" });
  await assert.rejects(client.codexApi("models", { ...edited, instanceId: randomUUID() }), { code: "API_CHANGED" });
  assert.deepEqual(await client.codexApi("models", edited), { models: ["fixture"] });
  const next = (await client.codexApi("update", { ...edited, apiKey: rotated })).slot!;
  const stored = join(home, "profiles", slot.profile, "home", ".codex");
  assert.deepEqual(await readdir(stored), ["vag-api.json"]);
  const raw = await readFile(join(stored, "vag-api.json"), "utf8");
  assert.ok(raw.includes(rotated) && !raw.includes(config.apiKey));
  const restored = await restart();
  assert.deepEqual((await restored.listProfiles()).profiles[0]?.api, next);
  assert.equal((await restored.authStatus(slot.profile)).status, "authenticated");
  await assert.rejects(restored.deleteIdleProfile(slot.profile, randomUUID()), { code: "PROFILE_CHANGED" });
  await assert.rejects(restored.deleteIdleProfile(slot.profile, slot.instanceId), { code: "API_CHANGED" });
  await assert.rejects(restored.deleteIdleProfile(slot.profile, slot.instanceId, undefined, edited.revision), { code: "API_CHANGED" });
  await restored.deleteIdleProfile(slot.profile, slot.instanceId, undefined, next.revision);
  assert.deepEqual((await restored.listProfiles()).profiles, []);
});

test("API roles · checked dispatch, no bridge, no cross-client run, no edit or removal while busy", async t => {
  const { client, connect, create, run, gates } = await fixture(t);
  const slot = await create();
  const input = run(slot);
  const other = (await connect()).client;
  await assert.rejects(collect(other.run(input)), { code: "PAIR_FORBIDDEN" });
  await assert.rejects(collect(client.run({ ...input, apiBinding: undefined })), { code: "API_CHANGED" });
  await assert.rejects(collect(client.run({ ...input, permissionMode: "default" })), { code: "PAIR_FORBIDDEN" });
  await assert.rejects(collect(client.run({ ...input, permissionMode: undefined })), { code: "PAIR_FORBIDDEN" });
  await assert.rejects(collect(client.run({ ...input, vpsWorkspace: "other" })), { code: "PAIR_FORBIDDEN" });
  await assert.rejects(collect(client.run({ ...input, workspaceMode: "local-bridge" })), { code: "PAIR_FORBIDDEN" });
  const result = await collect(client.run(input));
  assert.ok(result.some(e => e.type === "text_delta" && e.delta === "OK"));
  const active = collect(client.run({ ...input, message: "hold" }));
  await gates.started.promise;
  await assert.rejects(client.codexApi("update", slot), { code: "PROFILE_BUSY" });
  await assert.rejects(client.deleteIdleProfile(slot.profile, slot.instanceId), { code: "PROFILE_BUSY" });
  assert.deepEqual((await other.listRuns()).runs, []);
  gates.open.resolve();
  await active;
  await client.revokeSelf();
  await assert.rejects(client.codexApi("models", slot), { status: 401 });
});

test("API roles · reject URL secrets and operation paths, allow explicit loopback and HTTPS roots", () => {
  assert.equal(apiBase("http://localhost:57978/v1/"), "http://127.0.0.1:57978/v1");
  assert.equal(apiBase("https://example.org/v1"), "https://example.org/v1");
  for (const target of ["http://192.168.1.1/v1", "https://user@example.org/v1", "https://example.org/v1?key=x",
    "http://localhost:57978/v1/responses", "http://localhost:57978/v1/models", "file:///tmp/v1"])
    assert.throws(() => apiBase(target), { code: "API_CONFIG" });
});
