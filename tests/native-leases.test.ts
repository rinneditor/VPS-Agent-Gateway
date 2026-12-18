import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rename } from "node:fs/promises";
import { nativeFixture } from "./native-fixture.js";
import { collect } from "./fixtures.js";
import type { NativeCreate } from "../src/sdk/protocol.js";

test("native authorization, direction, boot generation and fail-closed probes", async t => {
  const { admin, client, connect, executor, role, state } = await nativeFixture(t);
  await assert.rejects(admin.nativeCapabilities(), { code: "CAPABILITY_UNAVAILABLE" });
  await assert.rejects(admin.prepareNative(executor), { status: 403 });
  const read = await connect(["node:read"]);
  await assert.rejects(read.client.prepareNative(executor), { status: 403 });
  const limited = await connect(["node:read", "native:use"]);
  assert.ok((await limited.client.nativeCapabilities()).adapters.every(a => a.remotePart === "executor"));
  await assert.rejects(limited.client.prepareNative(role), { status: 403 });
  for (const extra of [{ profileId: "alice" }, { url: "test" }, { mcpBridge: {} }, { permissionMode: "bypass" },
      { execAuth: "fixture" }, { args: [] }, { env: {} }])
    await assert.rejects(client.prepareNative({ ...executor, ...extra } as NativeCreate), { status: 400 });
  await assert.rejects(client.prepareNative({ ...role, bootId: randomUUID() }), { code: "BINDING_CHANGED" });
  state.version = "unknown";
  await assert.rejects(client.prepareNative(executor), { code: "CAPABILITY_UNAVAILABLE" });
  state.version = "";
  state.isolated = false;
  await assert.rejects(client.prepareNative(role), { code: "ISOLATION_UNAVAILABLE" });
  assert.equal(state.live, 0);
});

test("leases deduplicate, enforce v1 locks, maintain hard expiry and isolate cancellation", async t => {
  const { client, connect, admin, executor, role, state } = await nativeFixture(t);
  const [a, b] = await Promise.all([client.prepareNative(executor), client.prepareNative(executor)]);
  assert.deepEqual(a, b);
  await assert.rejects(client.prepareNative({ ...executor, timeoutSec: 1 }), { code: "RUN_ID_CONFLICT" });
  await assert.rejects(client.prepareNative({ ...executor, runId: "later" }), { code: "WORKSPACE_BUSY" });
  await assert.rejects(collect(admin.run({ profileId: "alice", message: "test", workspaceMode: "vps-workspace",
    vpsWorkspace: "project" })), { code: "WORKSPACE_BUSY" });
  const other = await connect();
  await assert.rejects(other.client.nativeStatus(a.runId), { status: 404 });
  const p = await client.prepareNative(role);
  await assert.rejects(admin.logout("alice"), { code: "PROFILE_BUSY" });
  await assert.rejects(admin.deleteProfile("alice"), { code: "PROFILE_BUSY" });
  await assert.rejects(collect(admin.run({ profileId: "alice", message: "test" })), { code: "PROFILE_BUSY" });
  assert.equal((await client.nativeControl(p, "cancel")).state, "cancelling");
  assert.equal((await client.nativeControl(p, "cancel")).state, "aborted");
  for (let i = 0; i < 5; i++) {
    state.time += 20000;
    const next = await client.nativeControl(a, "renew");
    assert.ok(next.expiresAt <= a.expiresAt + 90000);
  }
  state.time += 20001;
  await assert.rejects(client.nativeControl(a, "renew"), { code: "LEASE_EXPIRED" });
  assert.equal((await client.nativeStatus(a.runId)).state, "failed");
  state.time += 600001;
  await assert.rejects(client.nativeStatus(a.runId), { status: 404 });
});

test("workspace replacement changes the opaque binding before launch", async t => {
  const { client, root, executor, state } = await nativeFixture(t);
  const lease = await client.prepareNative(executor);
  const socket = await client.openNativeChannel(lease);
  await rename(root, root + "-old");
  await mkdir(root);
  const events = await collect(client.startNative(lease, {}));
  assert.equal(events.at(-1)?.type, "failed");
  assert.equal((await client.nativeStatus(lease.runId)).reason, "BINDING_CHANGED");
  assert.equal(state.live, 0);
  socket.destroy();
  await assert.rejects(client.prepareNative({ ...executor, runId: "fresh", expectedWorkspaceKey: lease.workspaceKey }),
    { code: "BINDING_CHANGED" });
});

test("service restart changes boot identity and invalidates prior leases without replay", async t => {
  const first = await nativeFixture(t);
  const old = await first.client.prepareNative(first.executor);
  const channel = await first.client.openNativeChannel(old);
  const stream = first.client.startNative(old, {})[Symbol.asyncIterator]();
  await stream.next();
  await first.gateway.close();
  assert.equal(first.state.live, 0);
  channel.destroy();
  await stream.next().catch(() => {});
  const second = await nativeFixture(t);
  assert.notEqual(first.executor.bootId, second.executor.bootId);
  await assert.rejects(second.client.prepareNative({ ...second.executor, bootId: old.bootId }), { code: "BINDING_CHANGED" });
  await assert.rejects(second.client.nativeStatus(old.runId), { status: 404 });
});

import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

test("B3 delayed cleanup confirms once, no second terminal event and no stale unlock", async t => {
  const { client, executor, state } = await nativeFixture(t);
  let confirm!: (success: boolean) => void;
  state.stopping = new Promise(resolve => { confirm = resolve; });
  const lease = await client.prepareNative(executor);
  const socket = await client.openNativeChannel(lease);
  const stream = client.startNative(lease, {})[Symbol.asyncIterator]();
  await stream.next();
  await client.nativeControl(lease, "cancel");
  await client.nativeControl(lease, "cancel");
  assert.equal((await stream.next()).value.type, "unknown");
  assert.equal((await stream.next()).done, true);
  assert.equal((await client.nativeStatus(lease.runId)).cleanupConfirmed, false);
  const later = { ...executor, runId: "later", execAuthDigest: "b".repeat(64) };
  await assert.rejects(client.prepareNative(later), { code: "WORKSPACE_BUSY" });
  state.time += 900000;
  await assert.rejects(client.prepareNative(later), { code: "WORKSPACE_BUSY" });
  confirm(true);
  await delay(10);
  const status = await client.nativeStatus(lease.runId);
  assert.equal(status.cleanupConfirmed, true);
  assert.equal(status.state, "aborted");
  assert.equal(status.lastSeq, 2);
  const next = await client.prepareNative(later);
  await client.nativeControl(lease, "cancel");
  await assert.rejects(client.prepareNative({ ...later, runId: "third" }), { code: "WORKSPACE_BUSY" });
  await client.nativeControl(next, "cancel");
  assert.equal(state.stops, 1);
  socket.destroy();
});

test("B4 nested workspace locks are symmetric, atomic and distinguish path segments", async t => {
  const { client, executor, root, admin } = await nativeFixture(t);
  await Promise.all([mkdir(root + "/child"), mkdir(root + "/sibling"), mkdir(root + "-2")]);
  const prepare = (vpsWorkspace: string) => client.prepareNative({ ...executor, vpsWorkspace,
    runId: randomUUID(), execAuthDigest: randomBytes(32).toString("hex") });
  for (const [a, b] of [["project", "project/child"], ["project/child", "project"]] as const) {
    const lease = await prepare(a);
    await assert.rejects(prepare(b), { code: "WORKSPACE_BUSY" });
    await assert.rejects(collect(admin.run({ profileId: "alice", message: "hello", workspaceMode: "vps-workspace",
      vpsWorkspace: b })), { code: "WORKSPACE_BUSY" });
    const independent = await prepare(a === "project" ? "project-2" : "project/sibling");
    await client.nativeControl(independent, "cancel");
    await client.nativeControl(lease, "cancel");
  }
  const results = await Promise.allSettled([prepare("project"), prepare("project/child")]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
});
