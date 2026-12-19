import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { VagClient } from "../src/sdk/client.js";
import type { ClientScope } from "../src/sdk/protocol.js";
import { Grants } from "../src/security/grants.js";
import { startGateway } from "../src/server/server.js";
import { createRunners } from "../src/runners/index.js";
import { claudeRunner } from "../src/runners/claude-code.js";
import type { ApiHost } from "../src/server/api-roles.js";
import { mockExecutor, pushEvents, scratch } from "./fixtures.js";

test("VAG 23 Claude API roles use a separate slot, protocol and redacted summary", async t => {
  const home = await scratch(t);
  const key = randomUUID();
  const provider = createServer((req, res) => {
    if (req.headers["x-api-key"] !== key) return void res.writeHead(401).end();
    if (req.url === "/v1/models") return void res.end(JSON.stringify({ data: [{ id: "claude-test" }] }));
    if (req.url === "/v1/messages") return void res.end(JSON.stringify({ id: "m" }));
    res.writeHead(404).end();
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const baseUrl = "http://127.0.0.1:" + (provider.address() as AddressInfo).port;
  const scopes: ClientScope[] = ["node:read", "runs:use", "profiles:api"];
  const grants = new Grants(join(home, "clients"), join(home, "checkpoint"), scopes);
  const host: ApiHost = { cli: "claude-code", bases: new Set([baseUrl]),
    info: { cli: "claude-code", available: true, version: "2.1.351", images: true },
    async run(profile, _request, ctx) { assert.equal(profile.cli, "claude-code"); ctx.sink.emit({ type: "text_delta", delta: "ok" }); } };
  await mkdir(join(home, "workspaces", "demo"), { recursive: true });
  const gateway = await startGateway({ home, token: randomUUID(), port: 0, clients: { grants, profiles: [], workspaces: ["demo"] },
    apiHosts: { "claude-code": host }, runners: createRunners({ probeHome: home }), guard: { minRunIntervalMs: 0 } });
  t.after(() => gateway.close());
  const grant = grants.pair({ version: 1, requestId: randomUUID(), clientId: randomUUID(), label: "claude", scopes });
  const client = new VagClient({ token: grant.token, baseUrl: "http://127.0.0.1:" + gateway.address.port });
  await client.activateClient(grant);
  assert.ok((await client.info()).capabilities?.includes("claude-api-roles-v1"));
  const slot = (await client.claudeApi("create", { profile: "claude-slot", baseUrl, apiKey: key, model: "claude-test" })).slot!;
  assert.equal(slot.cli, "claude-code");
  assert.ok(!JSON.stringify(slot).includes(key));
  const profile = await gateway.profiles.get(slot.profile);
  const commands: { env?: NodeJS.ProcessEnv }[] = [];
  const runner = claudeRunner({ probeHome: home, execute: mockExecutor(command => {
    commands.push(command);
    pushEvents(command, [{ type: "result", subtype: "success", result: { status: "success", response: key } }]);
    return 0;
  }) });
  const runEvents: unknown[] = [];
  await runner.run(profile, { profileId: slot.profile, message: "hello" }, {
    cwd: profile.emptyCwd, signal: new AbortController().signal,
    sink: { session() {}, emit(event) { runEvents.push(event); }, fail() {} },
  });
  assert.equal(commands[0]?.env?.ANTHROPIC_API_KEY, key);
  assert.ok(!JSON.stringify(runEvents).includes(key));
  assert.deepEqual(await client.claudeApi("models", slot), { models: ["claude-test"] });
  await client.claudeApi("test", slot);
  const updated = (await client.claudeApi("update", { ...slot, model: "claude-updated" })).slot!;
  assert.notEqual(updated.revision, slot.revision);
  await assert.rejects(client.claudeApi("models", slot), { code: "API_CHANGED" });
  const events = [];
  for await (const event of client.run({ profileId: updated.profile, message: "hello", workspaceMode: "vps-workspace",
    vpsWorkspace: "demo", permissionMode: "plan", apiBinding: { instanceId: updated.instanceId, revision: updated.revision } })) events.push(event);
  assert.ok(events.some(event => event.type === "text_delta" && event.delta === "ok"));
  await assert.rejects(client.claudeApi("models", { ...slot, baseUrl: "https://claude.example.test" }), { code: "API_TARGET" });
  const listed = (await client.listProfiles()).profiles[0]!;
  assert.equal(listed.api?.cli, "claude-code");
  assert.ok(!JSON.stringify(listed).includes(key));
  assert.deepEqual((await client.listApiRoles()).slots, [updated]);
  await client.deleteIdleProfile(updated.profile, updated.instanceId, undefined, updated.revision);
  assert.deepEqual((await client.listProfiles()).profiles, []);
});

test("VAG 23 remote-role kill switch hides account and API role discovery", async t => {
  const previous = process.env.VAG_REMOTE_ROLES;
  process.env.VAG_REMOTE_ROLES = "off";
  t.after(() => {
    if (previous === undefined) delete process.env.VAG_REMOTE_ROLES;
    else process.env.VAG_REMOTE_ROLES = previous;
  });
  const home = await scratch(t);
  const scopes: ClientScope[] = ["node:read", "runs:use", "profiles:api"];
  const grants = new Grants(join(home, "clients"), join(home, "checkpoint"), scopes);
  const host: ApiHost = { cli: "claude-code", bases: new Set(["https://api.anthropic.com"]),
    info: { cli: "claude-code", available: true, version: "2.1.351", images: true },
    async run() {} };
  const gateway = await startGateway({ home, token: randomUUID(), port: 0, clients: { grants, profiles: [], workspaces: [] },
    apiHosts: { "claude-code": host }, runners: createRunners({ probeHome: home }) });
  t.after(() => gateway.close());
  const grant = grants.pair({ version: 1, requestId: randomUUID(), clientId: randomUUID(), label: "off", scopes });
  const client = new VagClient({ token: grant.token, baseUrl: "http://127.0.0.1:" + gateway.address.port });
  await client.activateClient(grant);
  const info = await client.info();
  assert.ok(!info.capabilities?.includes("claude-api-roles-v1"));
  assert.deepEqual(await client.listApiRoles(), { slots: [] });
  await assert.rejects(client.claudeApi("models", { baseUrl: "https://api.anthropic.com", apiKey: randomUUID(), model: "x" }),
    { code: "PAIR_FORBIDDEN" });
});
