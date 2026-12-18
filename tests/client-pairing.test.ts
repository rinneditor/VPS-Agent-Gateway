import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Grants } from "../src/security/grants.js";
import { startGateway } from "../src/server/server.js";
import { VagClient, pairClient, parsePairResponse, resumePairing } from "../src/sdk/client.js";
import { PAIR_COMMAND, type PairRequest, type PairResponse } from "../src/sdk/protocol.js";
import { createRunners } from "../src/runners/index.js";
import { browserFixture, collect, deferred, mockExecutor, scratch } from "./fixtures.js";

const request = (): PairRequest => ({ version: 1, clientId: randomUUID(), requestId: randomUUID(),
  label: "test app", scopes: ["node:read", "runs:use", "native:use"] });
const digest = (token: string) => createHash("sha256").update(token).digest();
const locations = (home: string) => [join(home, "clients"), join(home, "outside", "checkpoint")] as const;

test("one-time issuance, expiry, replay, restart, rollback and safe storage failure", async t => {
  const home = await scratch(t);
  let time = 100000;
  const open = () => new Grants(...locations(home), ["node:read"], () => time);
  let db = open();
  const input = request();
  const results = await Promise.allSettled([1,2].map(async () => db.pair(input)));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.throws(() => db.pair(input), { code: "PAIR_PENDING", retryAfter: 120 });
  assert.throws(() => db.pair({ ...request(), expectedNodeId: randomUUID() }), { code: "PAIR_NODE_CHANGED" });
  const pair = db.pair(request());
  const stored = readFileSync(db.file, "utf8");
  assert.ok(!stored.includes(pair.token) && !JSON.stringify(db.list()).includes(pair.token));
  db = open();
  assert.equal(db.nodeId, pair.nodeId);
  const g = db.authenticate(digest(pair.token))!;
  time += 120000;
  assert.equal(db.authenticate(digest(pair.token)), undefined);
  assert.throws(() => db.activate(g, pair), { code: "PAIR_EXPIRED" });
  assert.throws(() => db.pair(input), { code: "PAIR_EXPIRED" });
  const fresh = db.pair(request());
  db.revoke(fresh.grantId);
  assert.deepEqual(db.revoke(fresh.grantId), { grantId: fresh.grantId, state: "revoked" });
  assert.equal(open().authenticate(digest(fresh.token)), undefined);
  writeFileSync(db.file, stored);
  assert.throws(open, { code: "PAIR_STORAGE" });
  const other = await scratch(t);
  const broken = new Grants(...locations(other));
  const pending = broken.pair(request());
  renameSync(broken.file, broken.file + ".bak");
  mkdirSync(broken.file);
  assert.throws(() => broken.revoke(pending.grantId), { code: "PAIR_STORAGE" });
  assert.equal(broken.authenticate(digest(pending.token)), undefined);
});

test("bounded stdio rejects invalid inputs without echoing secrets", () => {
  const cli = fileURLToPath(new URL("./vag-test-cli.mjs", import.meta.url));
  for (const input of ["private-marker", JSON.stringify(request()) + "\n{}", "x".repeat(9000)]) {
    const result = spawnSync(process.execPath, [cli, "client", "pair", "--stdio"], { input, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.equal(result.stderr, "");
    assert.equal(JSON.parse(result.stdout).error.code, "PAIR_INVALID");
    assert.ok(!result.stdout.includes("private-marker"));
  }
});

test("simulated SSH, activation reply loss, reduced info, old bearer, scope and self-revoke", async t => {
  const home = await scratch(t);
  const grants = new Grants(...locations(home));
  const logs: string[] = [];
  const gateway = await startGateway({ home, port: 0, token: "management", log: s => logs.push(s),
    runners: createRunners({ probeHome: home, execute: mockExecutor(() => 0) }),
    clients: { grants, profiles: ["visible"], workspaces: [] } });
  t.after(() => gateway.close());
  const baseUrl = "http://127.0.0.1:" + gateway.address.port;
  const admin = new VagClient({ baseUrl, token: "management" });
  await admin.createProfile("visible", "codex");
  await admin.createProfile("hidden", "codex");
  let saved!: PairResponse;
  let commits = 0;
  const transport = { baseUrl,
    async ssh(command: string, input: string) {
      assert.equal(command, PAIR_COMMAND);
      return JSON.stringify(grants.pair(JSON.parse(input))) + "\n";
    },
    async stageEncrypted(response: PairResponse) { saved = response; },
    async commit() { commits++; },
  };
  const req = request();
  await assert.rejects(pairClient({ ...transport, fetch: async (url, init) => {
    assert.ok(saved);
    const response = await fetch(url, init);
    assert.equal(response.status, 200);
    await response.text();
    throw new Error("lost reply");
  } }, req), /lost reply/);
  assert.equal(commits, 0);
  const client = await resumePairing(transport, saved);
  assert.equal(commits, 1);
  assert.equal(grants.list().length, 1);
  assert.deepEqual((await client.info()).profiles, ["visible"]);
  assert.deepEqual((await client.info()).clientGrant?.scopes, ["node:read"]);
  assert.equal((await admin.info()).profiles.length, 2);
  await assert.rejects(client.listRuns(), { status: 403 });
  await assert.rejects(client.deleteProfile("visible"), { status: 403 });
  await assert.rejects(client.activateClient({ ...saved, nodeId: randomUUID() }), { code: "PAIR_NODE_CHANGED" });
  for (const output of ["banner\n" + JSON.stringify(saved), JSON.stringify(saved) + "\n{}", "x".repeat(9000)]) {
    assert.throws(() => parsePairResponse(output, req), { code: "PAIR_INVALID" });
  }
  await client.revokeSelf();
  await assert.rejects(client.info(), { status: 401 });
  await assert.rejects(admin.revokeSelf(), { status: 403 });
  const pending = grants.pair(request());
  const second = new VagClient({ baseUrl, token: pending.token });
  await assert.rejects(second.info(), { status: 403 });
  await second.revokeSelf();
  await assert.rejects(second.activateClient(pending), { status: 401 });
  assert.ok(!JSON.stringify(logs).includes(saved.token));
  assert.equal((await admin.listProfiles()).profiles.length, 2);
});

test("two isolated callers cannot see or cancel each other's work, revocation aborts only the owner", async t => {
  const home = await scratch(t);
  const grants = new Grants(...locations(home), ["node:read", "runs:use", "profiles:manage"]);
  const runners = createRunners({ probeHome: home, execute: mockExecutor(() => 0) });
  const stopped = deferred();
  const finish = deferred();
  runners.codex.run = async (_profile, input, ctx) => {
    ctx.sink.session("test");
    await new Promise<void>(resolve => ctx.signal.addEventListener("abort", () => resolve(), { once: true }));
    if (input.profileId === "one") { stopped.resolve(); await finish.promise; }
  };
  const browser = browserFixture();
  const gateway = await startGateway({ home, port: 0, token: "management", runners, browserDriver: browser.driver,
    clients: { grants, profiles: ["one", "two"], workspaces: [], isolated: true } });
  t.after(() => { finish.resolve(); return gateway.close(); });
  const baseUrl = "http://127.0.0.1:" + gateway.address.port;
  const admin = new VagClient({ baseUrl, token: "management" });
  const connect = async (name: string) => {
    await admin.createProfile(name, "codex");
    const pair = grants.pair({ ...request(), scopes: ["node:read", "runs:use", "profiles:manage"] });
    const client = new VagClient({ baseUrl, token: pair.token });
    await client.activateClient(pair);
    const stream = client.run({ profileId: name, message: "hello", runId: name })[Symbol.asyncIterator]();
    await stream.next();
    return { pair, client, stream };
  };
  const a = await connect("one"), b = await connect("two");
  assert.deepEqual((await b.client.listRuns()).runs.map(x => x.runId), ["two"]);
  await assert.rejects(b.client.cancel("one"), { status: 404 });
  await assert.rejects(collect(b.client.run({ profileId: "other", message: "hi" })), { status: 403 });
  grants.revoke(a.pair.grantId);
  await stopped.promise;
  assert.equal((await admin.listRuns()).runs.length, 2);
  await assert.rejects(a.client.info(), { status: 401 });
  finish.resolve();
  await b.client.cancel("two");
  assert.equal((await b.stream.next()).value.type, "aborted");
  await a.stream.next().catch(() => {});
  assert.equal((await admin.listRuns()).runs.length, 0);
});

test("expiry, rate limit across restarts and bulk revocation", async t => {
  const home = await scratch(t);
  let clock = 10;
  const open = () => new Grants(...locations(home), ["node:read"], () => clock);
  const db = open();
  const pair = db.pair(request());
  const { nodeId, requestId, grantId } = pair;
  db.activate(db.authenticate(digest(pair.token))!, { nodeId, requestId, grantId });
  for (let i = 1; i < 10; i++) db.pair(request());
  const next = open();
  assert.throws(() => next.pair(request()), { code: "PAIR_RATE_LIMIT", retryAfter: 60 });
  clock = pair.expiresAt;
  assert.equal(next.authenticate(digest(pair.token)), undefined);
  next.pair(request());
  next.revokeAll();
  assert.ok(open().list().every(g => g.state === "revoked"));
});

test("SDK cancels pending grants, rejects nonlocal transport and incomplete old node replies", async t => {
  const home = await scratch(t);
  const grants = new Grants(...locations(home));
  const server = await startGateway({ home, port: 0, token: "management", clients: { grants, profiles: [], workspaces: [] } });
  t.after(() => server.close());
  const baseUrl = "http://127.0.0.1:" + server.address.port;
  const cancel = new AbortController();
  const transport = { baseUrl,
    async ssh(_command: string, stdin: string) { return JSON.stringify(grants.pair(JSON.parse(stdin))); },
    async stageEncrypted() {}, async commit() { assert.fail("unexpected commit"); } };
  await assert.rejects(pairClient({ ...transport, baseUrl: "http://remote.example" }, request()), { code: "PAIR_FORBIDDEN" });
  assert.equal(grants.list().length, 0);
  await assert.rejects(pairClient({ ...transport, signal: cancel.signal,
    async stageEncrypted() { cancel.abort(); } }, request()), { name: "AbortError" });
  await assert.rejects(pairClient(transport, request(), ["runs:use"]), /runs:use/);
  await assert.rejects(pairClient({ ...transport, fetch: (url, init) =>
    String(url).endsWith("/info") ? Promise.resolve(Response.json({ protocolVersion: "1.0" })) : fetch(url, init) },
    request()), { code: "PAIR_NODE_CHANGED" });
  assert.ok(grants.list().every(g => g.state === "revoked"));
});

test("browser grant ownership, idle browser cleanup and shared failed-auth budget", async t => {
  const home = await scratch(t);
  const grants = new Grants(...locations(home), ["node:read", "profiles:manage"]);
  const server = await startGateway({ home, port: 0, token: "management", guard: { maxAuthFailures: 2 },
    clients: { grants, profiles: ["visible"], workspaces: [], isolated: true },
    browserDriver: browserFixture().driver, runners: createRunners({ probeHome: home, execute: mockExecutor(() => 0) }) });
  t.after(() => server.close());
  const baseUrl = "http://127.0.0.1:" + server.address.port;
  const admin = new VagClient({ baseUrl, token: "management" });
  await admin.createProfile("visible", "codex");
  const pair = async () => {
    const grant = grants.pair({ ...request(), scopes: ["node:read", "profiles:manage"] });
    const client = new VagClient({ baseUrl, token: grant.token });
    await client.activateClient(grant);
    return client;
  };
  const a = await pair(), b = await pair();
  await a.startBrowser({ profileId: "visible" });
  await assert.rejects(b.stopBrowser(undefined, "visible"), { code: "BROWSER_BUSY" });
  await assert.rejects(b.startBrowser({ profileId: "hidden" }), { status: 403 });
  await a.revokeSelf();

  assert.equal(server.browser.status().status, "stopped");
  await b.info();
  await assert.rejects(a.info(), { status: 401 });
  await assert.rejects(new VagClient({ baseUrl, token: "bad" }).info(), { status: 429 });
  await assert.rejects(admin.info(), { status: 429 });
});

import type { PairRecovery, PairBinding, PairCommitState } from "../src/sdk/protocol.js";
import type { PairTransport } from "../src/sdk/client.js";
import type { TestContext } from "node:test";

async function recoveryFixture(t: TestContext) {
  const home = await scratch(t);
  const grants = new Grants(...locations(home));
  const gateway = await startGateway({ home, port: 0, token: "management",
    clients: { grants, profiles: [], workspaces: [] } });
  t.after(() => gateway.close());
  const baseUrl = "http://127.0.0.1:" + gateway.address.port;
  const old = grants.pair(request());
  const original = new VagClient({ baseUrl, token: old.token });
  await original.activateClient(old);
  const records = new Map<string, PairRecovery>();
  let saved!: PairResponse;
  const counts = { issue: 0, activate: 0, commit: 0, revoke: 0 };
  let evidence: PairCommitState = "unknown";
  const host: PairTransport = {
    baseUrl,
    async ssh(_, stdin) { counts.issue++; return JSON.stringify(grants.pair(JSON.parse(stdin))); },
    async stageEncrypted(p) { saved = p; records.set(p.grantId, { phase: "staged" }); },
    async readRecovery(b) { return records.get(b.grantId); },
    async markRecovery(b, state) { records.set(b.grantId, state); },
    async clearRecovery(b) { records.delete(b.grantId); },
    async inspectCommit(b: PairBinding) {
      assert.deepEqual(Object.keys(b).sort(), ["clientId", "grantId", "nodeId", "requestId"]);
      return evidence;
    },
    async commit() { counts.commit++; throw new Error("private-marker"); },
    async fetch(url, options) {
      if (options?.method === "POST") counts.activate++;
      if (options?.method === "DELETE") counts.revoke++;
      return fetch(url, options);
    },
  };
  return { host, records, counts, original, grants, get saved() { return saved; },
    setEvidence(value: PairCommitState) { evidence = value; },
    current: () => new VagClient({ baseUrl, token: saved.token }),
    async checkOld() { assert.equal((await original.info()).clientGrant?.grantId, old.grantId); } };
}

test("A1 confirmed rollback revokes only new grant and clears staged binding", async t => {
  const f = await recoveryFixture(t);
  f.setEvidence("rolled-back");
  await assert.rejects(pairClient(f.host, request()), { code: "PAIR_STORAGE" });
  assert.equal(f.records.size, 0);
  assert.equal(f.grants.list().at(-1)?.state, "revoked");
  await assert.rejects(f.current().info(), { status: 401 });
  await f.checkOld();
});

test("A2/A3 unknown commit survives restart, concurrent reconciliation never reactivates or recommits", async t => {
  const f = await recoveryFixture(t);
  const input = request();
  await Promise.all([1, 2].map(() => assert.rejects(pairClient(f.host, input), { code: "PAIR_COMMIT_UNKNOWN" })));
  assert.equal(f.records.get(f.saved.grantId)?.phase, "committing");
  await assert.rejects(resumePairing({ ...f.host, async inspectCommit() { throw Error("offline"); } },
    structuredClone(f.saved)), { code: "PAIR_COMMIT_UNKNOWN" });
  f.setEvidence("committed");
  const clients = await Promise.all([1, 2].map(() => resumePairing(f.host, structuredClone(f.saved))));
  await clients[0]!.info();
  assert.deepEqual(f.counts, { issue: 1, activate: 1, commit: 1, revoke: 0 });
  assert.equal(f.records.size, 0);
  await f.checkOld();
});

test("A4 storage failure, missing scopes, cancellation before and during commit", async t => {
  const f = await recoveryFixture(t);
  await assert.rejects(pairClient({ ...f.host, async stageEncrypted() { throw Error("secret"); } }, request()), { code: "PAIR_STORAGE" });
  await assert.rejects(pairClient(f.host, request(), ["runs:use"]), { code: "PAIR_FORBIDDEN" });
  const cancel = new AbortController();
  await assert.rejects(pairClient({ ...f.host, signal: cancel.signal, async stageEncrypted(p) {
    await f.host.stageEncrypted(p); cancel.abort();
  } }, request()), { name: "AbortError" });
  assert.equal(f.counts.activate, 0);
  assert.equal(f.counts.revoke, 3);
  const during = new AbortController();
  f.setEvidence("committed");
  const client = await pairClient({ ...f.host, signal: during.signal, async commit() { during.abort(); throw Error(); } }, request());
  await client.info();
  assert.equal(f.counts.revoke, 3);
  await f.checkOld();
});

test("A5 missing, timed out, unauthorized or wrong revoke receipts never re-activate", async t => {
  const f = await recoveryFixture(t);
  f.setEvidence("rolled-back");
  for (const mode of ["wrong", "unauthorized", "lost", "timeout"]) {
    let cleanupSignal: AbortSignal | null | undefined;
    const host = { ...f.host, fetch: (async (url, init) => {
      if (init?.method !== "DELETE") return f.host.fetch!(url, init);
      cleanupSignal = init.signal;
      if (mode === "timeout") return new Promise<Response>(() => {});
      if (mode === "lost") { await (await fetch(url, init)).text(); throw Error("private-marker"); }
      if (mode === "unauthorized") return Response.json({}, { status: 401 });
      return Response.json({ state: "revoked", grantId: "other" });
    }) as typeof fetch };
    await assert.rejects(pairClient(host, request()), error => {
      const e = error as import("../src/sdk/client.js").PairRecoveryError;
      assert.equal(e.code, "PAIR_REVOKE_UNCONFIRMED");
      assert.equal(e.originalCode, "PAIR_STORAGE");
      assert.ok(!JSON.stringify(e).includes(f.saved.token) && !String(e).includes("private-marker"));
      return true;
    });
    assert.ok(cleanupSignal);
    if (mode === "timeout") assert.ok(cleanupSignal.aborted);
    assert.equal(f.records.get(f.saved.grantId)?.phase, "revoking");
    const n = f.counts.activate;
    await assert.rejects(resumePairing(f.host, structuredClone(f.saved)),
      { code: mode === "lost" ? "PAIR_REVOKE_UNCONFIRMED" : "PAIR_STORAGE" });
    assert.equal(f.counts.activate, n);
    await f.checkOld();
  }
});

test("A6 host revision check preserves later successful binding and legacy errors stay unknown", async t => {
  const f = await recoveryFixture(t);
  const slow = deferred(), entered = deferred();
  let current = "";
  const first = pairClient({ ...f.host, async commit() {
    entered.resolve(); await slow.promise;
    if (current) throw Error("stale revision");
  } }, request());
  await entered.promise;
  const oldPending = f.saved;
  const next = await pairClient({ ...f.host, inspectCommit: undefined,
    async commit(info) { current = info.clientGrant!.grantId; } }, request());
  slow.resolve();
  await assert.rejects(first, { code: "PAIR_COMMIT_UNKNOWN" });
  assert.equal(f.records.get(oldPending.grantId)?.phase, "committing");
  assert.equal((await next.info()).clientGrant?.grantId, current);
  await assert.rejects(pairClient({ ...f.host, inspectCommit: undefined }, request()), { code: "PAIR_COMMIT_UNKNOWN" });
  await f.checkOld();
});

test("A3 a mismatched node identity stops recovery before further credential delivery", async t => {
  const f = await recoveryFixture(t);
  const methods: string[] = [];
  await assert.rejects(pairClient({ ...f.host, async fetch(url, init) {
    methods.push(init?.method ?? "");
    const result = await f.host.fetch!(url, init);
    return Response.json({ ...await result.json() as object, nodeId: randomUUID() });
  } }, request()), { code: "PAIR_NODE_CHANGED" });
  assert.deepEqual(methods, ["POST"]);
  assert.equal(f.records.size, 1);
  await f.checkOld();
});
