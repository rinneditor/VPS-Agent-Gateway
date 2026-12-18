import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID, randomBytes } from "node:crypto";
import { nativeFixture } from "./native-fixture.js";
import { collect } from "./fixtures.js";
import type { NativeCreate } from "../src/sdk/protocol.js";

test("authenticated single-use upgrade, bidirectional bytes, executor release and isolated files", { timeout: 30000 }, async t => {
  const { client, admin, connect, executor, root, other, state, baseUrl, grant } = await nativeFixture(t);
  const lease = await client.prepareNative(executor);
  const second = await connect();
  await assert.rejects(second.client.openNativeChannel(lease), { status: 404 });
  await assert.rejects(admin.openNativeChannel(lease), { status: 403 });
  await assert.rejects(client.openNativeChannel({ ...lease, leaseId: randomUUID() }), { status: 404 });
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(baseUrl + "/v1/native/leases/" + lease.runId + "/channel", { headers: {
      Authorization: "Bearer " + grant.token, Origin: "https://example.invalid", Upgrade: "vag-native-v1",
      Connection: "Upgrade", "X-VAG-Lease-Id": lease.leaseId } }, res => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject).end();
  });
  assert.equal(status, 403);
  const channel = await client.openNativeChannel(lease);
  await assert.rejects(client.openNativeChannel(lease), { status: 409 });
  await assert.rejects(collect(client.startNative(lease, { message: "not allowed" })), { status: 400 });
  const events = client.startNative(lease, {})[Symbol.asyncIterator]();
  assert.equal((await events.next()).value.type, "ready");
  assert.equal(state.args[0], "exec-server");
  await assert.rejects(collect(client.startNative(lease, {})), { status: 409 });
  const response = once(channel, "data");
  channel.write("patch");
  assert.equal(String((await response)[0]), "patch");
  assert.equal(await readFile(join(root, "same.txt"), "utf8"), "executor");
  assert.equal(await readFile(join(other, "same.txt"), "utf8"), "unchanged");
  // Keep each write below the capacity of Windows' synchronous child pipes.
  // The same 2 MiB is checked on every platform.
  const payload = Buffer.alloc(16 * 1024, 77);
  for (let i = 0; i < 128; i++) {
    let received = 0;
    const echoed = new Promise<void>((resolve, reject) => {
      const lost = () => reject(new Error("Echo channel closed before the block completed"));
      channel.once("close", lost);
      const onData = (chunk: Buffer) => {
        received += chunk.length;
        if (received > payload.length || !chunk.equals(Buffer.alloc(chunk.length, 77))) reject(new Error("Invalid echo"));
        if (received === payload.length) { channel.off("data", onData); channel.off("close", lost); resolve(); }
      };
      channel.on("data", onData);
    });
    if (!channel.write(payload)) await once(channel, "drain");
    await echoed;
  }
  assert.equal((await client.nativeControl(lease, "release")).state, "released");
  assert.equal((await events.next()).value.type, "released");
  assert.equal(state.live, 0);
  channel.destroy();
});

test("remote role verifies environment before approval, rejection, stale replies and tool errors", async t => {
  const { client, role, state, root, other } = await nativeFixture(t);
  for (const scenario of ["bad-root", "approve", "deny", "expired", "tool-error"]) {
    state.wrongRoot = scenario === "bad-root";
    state.toolError = scenario === "tool-error";
    state.expired = scenario === "expired";
    const lease = await client.prepareNative({ ...role, runId: scenario });
    const channel = await client.openNativeChannel(lease);
    await assert.rejects(collect(client.startNative(lease, { message: "hello", sessionId: "untrusted" } as never)), { status: 400 });
    const events = client.startNative(lease, { message: "hello", execAuth: randomBytes(32).toString("base64url") })[Symbol.asyncIterator]();
    const start = (await events.next()).value;
    if (state.wrongRoot) {
      assert.equal(start.type, "failed");
      assert.equal(state.turns, 0);
      channel.destroy();
      continue;
    }
    assert.equal(start.type, "ready");
    assert.deepEqual(state.calls.slice(-2), ["environment/add", "environment/info"]);
    const approval = (await events.next()).value;
    assert.equal(approval.type, "approval");
    const requestId = approval.requestId;
    if (!state.expired) {
      await assert.rejects(client.replyNative(lease, { requestId: "other", decision: "approve" }), { code: "INTERACTION_STALE" });
      const patch = scenario === "approve" ? once(channel, "data") : undefined;
      await client.replyNative(lease, { requestId, decision: scenario === "deny" ? "deny" : "approve" });
      if (patch) {
        assert.equal(String((await patch)[0]), "patch");
        await writeFile(join(root, "same.txt"), "local-executor");
        channel.write("applied");
      }
    }
    let last = (await events.next()).value;
    if (last.type === "tool_result") last = (await events.next()).value;
    assert.equal(last.type, scenario === "approve" ? "completed" : "failed");
    await assert.rejects(client.replyNative(lease, { requestId, decision: "deny" }), { code: "INTERACTION_STALE" });
    channel.destroy();
  }
  assert.equal(await readFile(join(root, "same.txt"), "utf8"), "local-executor");
  assert.equal(await readFile(join(other, "same.txt"), "utf8"), "unchanged");
});

test("Claude stdio half-close, revocation and unconfirmed cleanup keep failures separate", async t => {
  const { client, grants, grant, executor, state } = await nativeFixture(t);
  const { execAuthDigest: _, ...base } = executor;
  const input: NativeCreate = { ...base, cli: "claude-code", transport: "claude-mcp-stdio" };
  for (const runId of ["half", "uncertain"]) {
    const lease = await client.prepareNative({ ...input, runId });
    const channel = await client.openNativeChannel(lease);
    const events = client.startNative(lease, {})[Symbol.asyncIterator]();
    assert.equal((await events.next()).value.type, "ready");
    assert.deepEqual(state.args, ["mcp", "serve"]);
    state.confirmed = runId === "half";
    channel.end();
    const final = (await events.next()).value;
    assert.equal(final.reason, state.confirmed ? "CHANNEL_LOST" : "CLEANUP_UNCONFIRMED");
    assert.equal(final.type, state.confirmed ? "failed" : "unknown");
  }
  await assert.rejects(client.prepareNative({ ...input, runId: "locked" }), { code: "WORKSPACE_BUSY" });
  grants.revoke(grant.grantId);
  await assert.rejects(client.nativeStatus("locked"), { status: 401 });
});

test("revocation cuts off the owned native child and frees its workspace after cleanup", async t => {
  const { client, grants, grant, executor, state, connect } = await nativeFixture(t);
  const lease = await client.prepareNative(executor);
  const channel = await client.openNativeChannel(lease);
  const events = client.startNative(lease, {})[Symbol.asyncIterator]();
  await events.next();
  const closed = once(channel, "close");
  grants.revoke(grant.grantId);
  await closed;
  await events.next().catch(() => {});
  for (let i = 0; state.live && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(state.live, 0);
  const second = await connect();
  await assert.rejects(second.client.prepareNative(executor), { status: 403 });
  assert.equal((await second.client.prepareNative({ ...executor, execAuthDigest: "b".repeat(64) })).state, "prepared");
});

import { deferred } from "./fixtures.js";
import { mkdir, rename } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

test("B1 delayed proof never delivers early input, revoked, expired, replaced or disconnected work", async t => {
  for (const scenario of ["early", "bad-proof", "expired", "revoke", "disconnect", "replace", "cancel"]) {
    await t.test(scenario, async t => {
      const { client, state, executor, root, grant, grants } = await nativeFixture(t);
      const gate = deferred();
      state.verification = gate.promise;
      const lease = await client.prepareNative(executor);
      const stream = await client.openNativeChannel(lease);
      const events = collect(client.startNative(lease, {})).catch(() => []);
      for (let i = 0; !state.live && i < 150; i++) await delay(10);
      assert.equal(state.live, 1);
      if (scenario === "early") {
        stream.write("patch");
        await once(stream, "close");
      } else if (scenario === "bad-proof") state.proof = false;
      else if (scenario === "expired") state.time += 31000;
      else if (scenario === "revoke") grants.revoke(grant.grantId);
      else if (scenario === "disconnect") { stream.destroy(); await delay(50); }
      else if (scenario === "cancel") await client.nativeControl(lease, "cancel");
      else { await rename(root, root + "-old"); await mkdir(root); }
      gate.resolve();
      const seen = await events;
      assert.ok(!seen.some(e => e.type === "ready"));
      for (let i = 0; state.live && i < 150; i++) await delay(10);
      assert.equal(state.deliveries, 0);
      assert.equal(state.live, 0);
      assert.equal(await readFile(join(scenario === "replace" ? root + "-old" : root, "same.txt"), "utf8"), "unchanged");
      stream.destroy();
    });
  }
});

test("B1 role rejects uncontrolled handshake and raw pre-ready bytes", async t => {
  const { client, state, role } = await nativeFixture(t);
  state.controlled = false;
  await assert.rejects(client.prepareNative(role), { code: "ISOLATION_UNAVAILABLE" });
  state.controlled = true;
  const lease = await client.prepareNative(role);
  const stream = await client.openNativeChannel(lease);
  const closed = once(stream, "close");
  stream.write("early");
  await closed;
  assert.equal(state.deliveries, 0);
  assert.equal(state.turns, 0);
  assert.equal((await client.nativeStatus(lease.runId)).state, "failed");
});

test("B2 verified Read is the sole discoverable and callable tool on the real channel", async t => {
  const { client, state, executor } = await nativeFixture(t);
  const { execAuthDigest: _, ...base } = executor;
  const lease = await client.prepareNative({ ...base, cli: "claude-code", transport: "claude-mcp-stdio" });
  const channel = await client.openNativeChannel(lease);
  const events = client.startNative(lease, {})[Symbol.asyncIterator]();
  assert.equal((await events.next()).value.type, "ready");
  const send = (method: string, id?: number, params = {}) =>
    channel.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  const call = async (method: string, id: number, params = {}) => {
    const data = once(channel, "data");
    send(method, id, params);
    return JSON.parse(String((await data)[0])).result;
  };
  await call("initialize", 1);
  send("notifications/initialized");
  assert.deepEqual((await call("tools/list", 2)).tools, [{ name: "Read" }]);
  assert.deepEqual(await call("tools/call", 3, { name: "Read" }), { content: [] });
  const before = state.deliveries;
  send("tools/call", 4, { name: "Bash" });
  assert.equal((await events.next()).value.type, "failed");
  assert.equal(state.deliveries, before);
  assert.equal(state.live, 0);
  channel.destroy();
});
