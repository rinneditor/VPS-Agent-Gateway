import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { Duplex, PassThrough } from "node:stream";
import test from "node:test";
import assert from "node:assert/strict";
import { codexControl } from "../src/runners/codex-control.js";
import { codexRpc } from "../src/runners/codex-rpc.js";
import { negotiateNative } from "../src/sdk/client.js";
import { parseNative } from "../src/server/native-request.js";
import type { NativeCapabilities } from "../src/sdk/protocol.js";
import { deferred } from "./fixtures.js";

function endpoint() {
  const output = new PassThrough(), input = new PassThrough();
  const channel = Duplex.from({ readable: output, writable: input });
  channel.on("error", () => {});
  return { input, output, channel };
}
function frame(value: unknown, masked: boolean) {
  const bytes = Buffer.from(JSON.stringify(value));
  assert.ok(bytes.length < 126);
  const mask = masked ? randomBytes(4) : Buffer.alloc(0);
  if (masked) for (let i = 0; i < bytes.length; i++) bytes[i] = bytes[i]! ^ mask[i % 4]!;
  return Buffer.concat([Buffer.from([0x81, bytes.length + (masked ? 128 : 0)]), mask, bytes]);
}
const ticket = randomBytes(32).toString("base64url");
const upgrade = Buffer.from("GET / HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nAuthorization: Bearer " + ticket + "\r\n\r\n");
const upgraded = Buffer.from("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
const init = frame({ id: 1, method: "initialize", params: { clientName: "codex-environment", resumeSessionId: null } }, true);
const initialized = frame({ method: "initialized", params: {} }, true);
const query = frame({ id: 2, method: "environment/info", params: null }, true);
const reply = (id: number) => frame({ id, result: { cwd: "file:///workspace" } }, false);

test("22 · the real WebSocket preflight handles split frames and promotes only after the bound response", async t => {
  const role = endpoint(), peer = endpoint();
  const gate = codexControl(role.channel, peer.channel, ticket, () => assert.fail("Unexpected channel loss"));
  t.after(() => gate.close());
  const send = async (source: typeof role, dest: typeof role, bytes: Buffer) => {
    const next = once(dest.input, "data");
    for (const b of bytes) source.output.write(Buffer.from([b]));
    assert.deepEqual((await next)[0], bytes);
  };
  await send(role, peer, upgrade);
  await send(peer, role, upgraded);
  await send(role, peer, init);
  await send(peer, role, reply(1));
  await send(role, peer, initialized);
  await send(role, peer, query);
  assert.throws(() => gate.promote(), { code: "CHANNEL_LOST" });
  await send(peer, role, reply(2));
  gate.promote();
  const actual = once(peer.input, "data");
  const bytes = randomBytes(8192);
  role.output.write(bytes);
  assert.deepEqual((await actual)[0], bytes);
});

test("22 · no unverified WebSocket request, reply, early tool bytes or partial frame passes the gate", async t => {
  for (const mode of ["ticket", "request", "wrong-id", "fragment", "oversize", "trailing"]) {
    await t.test(mode, { timeout: 2000 }, async t => {
      const role = endpoint(), peer = endpoint(), lost = deferred();
      const gate = codexControl(role.channel, peer.channel, ticket, lost.resolve);
      t.after(() => gate.close());
      const writes: Buffer[] = [];
      peer.input.on("data", data => writes.push(data));
      if (mode === "ticket") role.output.write(upgrade.toString().replace(ticket, "other"));
      else {
        role.output.write(upgrade);
        await new Promise(resolve => setImmediate(resolve));
        peer.output.write(upgraded);
        await new Promise(resolve => setImmediate(resolve));
        if (mode === "request") role.output.write(frame({ id: 1, method: "fs/writeFile" }, true));
        if (mode === "fragment") role.output.write(Buffer.from([1, 128]));
        if (mode === "oversize") role.output.write(Buffer.alloc(65537));
        if (mode === "wrong-id") {
          role.output.write(init);
          await new Promise(resolve => setImmediate(resolve));
          peer.output.write(reply(9));
        }
        if (mode === "trailing") role.output.write(Buffer.concat([init, frame({ method: "exec" }, true)]));
      }
      await lost.promise;
      assert.deepEqual(Buffer.concat(writes), mode === "ticket" ? Buffer.alloc(0) :
        mode === "wrong-id" || mode === "trailing" ? Buffer.concat([upgrade, init]) : upgrade);
      assert.throws(() => gate.promote());
    });
  }
});

test("22 · native identities exclude mixed credentials, local paths, wrong digests and executor roles", () => {
  const base = { version: 1, nodeId: "node", bootId: "boot", runId: "test", bindingId: "binding", cli: "codex",
    remotePart: "role", transport: "codex-exec-ws", permissionMode: "default", timeoutSec: 60,
    workspaceKey: "project", profileId: "pool", profileInstanceId: randomUUID(), apiRevision: randomUUID(),
    workspaceRootDigest: "b".repeat(64) };
  assert.deepEqual(parseNative(base), base);
  for (const change of [{ accountRevision: randomUUID() }, { workspaceRootDigest: "file:///workspace" },
    { apiRevision: "a/b" }, { remotePart: "executor" }, { apiKey: randomUUID() }, { command: "stop" }])
    assert.throws(() => parseNative({ ...base, ...change }));
  const caps = (version: string, part: "role" | "executor"): NativeCapabilities => ({
    version: 1, nodeId: "n", bootId: "b", adapters: [{ cli: "codex", remotePart: part, cliVersion: version,
      available: true, permissions: ["default"], features: ["workspace-bound", "cancel"], transport: "codex-exec-ws" }] });
  for (const version of ["0.177.4", "0.178.0"]) {
    assert.equal(negotiateNative(caps(version, "role"), caps(version, "executor"), "role", "codex", "default"), "codex-exec-ws");
  }
  assert.equal(negotiateNative(caps("0.177.4", "role"), caps("0.178.0", "executor"), "role", "codex", "default"), undefined);
  assert.equal(negotiateNative(caps("0.179.0", "role"), caps("0.179.0", "executor"), "role", "codex", "default"), undefined);
});

test("22 · app-server RPC keeps replies separate from events and closes pending calls on exit", async () => {
  const lines: string[] = [];
  const rpc = codexRpc(async line => { lines.push(line); });
  const initialized = rpc.initialize();
  rpc.receive('{"id":1,"res');
  rpc.receive('ult":{}}\n');
  await initialized;
  assert.deepEqual(lines.map(line => JSON.parse(line).method), ["initialize", "initialized"]);
  const call = rpc.call("environment/info", {});
  rpc.receive('{"method":"warning","params":{}}\n{"id":2,"result":{"cwd":"file:///workspace"}}\n');
  assert.deepEqual(await call, { cwd: "file:///workspace" });
  assert.equal((await rpc.events[Symbol.asyncIterator]().next()).value.method, "warning");
  const outstanding = rpc.call("turn/interrupt", {});
  rpc.close();
  await assert.rejects(outstanding, { code: "CHANNEL_LOST" });
  await assert.rejects(rpc.call("turn/start", {}), { code: "CHANNEL_LOST" });
});
