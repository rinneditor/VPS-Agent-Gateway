import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, copyFile, lstat, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { VagClient, pairClient } from "../dist/client.js";

const root = await mkdtemp("/tmp/vag-pair-");
const home = join(root, ".vag");
const cli = join(home, "bin/vag.mjs");
const env = { HOME: root, PATH: "/usr/bin:/bin", LANG: "C.UTF-8" };
const fixture = () => ({ version: 1, label: "fixture", clientId: randomUUID(), requestId: randomUUID(), scopes: ["node:read"] });
let service;
let baseUrl;
const logs = [];
const start = async (enabled = "on") => {
  service = spawn(process.execPath, [cli, "serve", "--port", "0"], {
    env: { ...env, VAG_TOKEN: randomUUID(), VAG_CLIENT_PAIRING: enabled } });
  service.stderr.on("data", b => logs.push(String(b)));
  const [ready] = await once(service.stdout, "data", { signal: AbortSignal.timeout(8000) });
  baseUrl = String(ready).trim().split(" ").at(-1);
};
const stop = async () => {
  if (service && service.exitCode === null && service.signalCode === null) {
    const done = once(service, "exit");
    service.kill("SIGTERM");
    await done;
  }
};
async function local(args, input = "", status = 0) {
  const child = spawn(process.execPath, [cli, "client", ...args], { env });
  let out = "", err = "";
  child.stdout.on("data", b => out += b);
  child.stderr.on("data", b => err += b);
  child.stdin.end(input);
  const [code] = await once(child, "close");
  assert.equal(code, status);
  assert.equal(err, "");
  assert.equal(out.trim().split("\n").length, 1);
  return out;
}
try {
  await mkdir(join(home, "bin"), { recursive: true, mode: 0o700 });
  await copyFile(new URL("../dist/vag.mjs", import.meta.url), cli);
  await start();
  const dir = join(home, "clients"), sock = join(dir, "control.sock");
  assert.equal((await lstat(dir)).mode & 0o777, 0o700);
  assert.equal((await lstat(sock)).mode & 0o777, 0o600);
  let saved;
  const req = fixture();
  const args = ["pair", "--stdio"];
  const client = await pairClient({ baseUrl,
    ssh: async (cmd, input) => {
      assert.equal(cmd, "node ~/.vag/bin/vag.mjs client pair --stdio");
      return local(args, input);
    },
    stageEncrypted: async value => { saved = value; },
    commit: async info => assert.equal(info.clientGrant.grantId, saved.grantId),
  }, req);
  assert.equal((await client.info()).nodeId, saved.nodeId);
  assert.equal(JSON.parse(await local(args, JSON.stringify(req), 1)).error.code, "PAIR_EXPIRED");
  let failed;
  await assert.rejects(pairClient({ baseUrl,
    ssh: async (_, input) => local(args, input),
    stageEncrypted: async pair => { failed = pair; },
    commit: async () => { throw new Error("fixture rollback"); },
    inspectCommit: async () => "rolled-back",
  }, fixture()), { code: "PAIR_STORAGE" });
  await assert.rejects(new VagClient({ baseUrl, token: failed.token }).info(), { status: 401 });
  assert.equal((await client.info()).clientGrant.grantId, saved.grantId);
  await chmod(dir, 0o755);
  assert.equal(JSON.parse(await local(["list"], "", 1)).error.code, "PAIR_FORBIDDEN");
  await chmod(dir, 0o700);
  await stop();
  await start();
  const restored = new VagClient({ baseUrl, token: saved.token });
  assert.equal((await restored.info()).nodeId, saved.nodeId);
  assert.ok(!(await local(["list"])).includes(saved.token));
  await local(["revoke", saved.grantId]);
  await local(["revoke", saved.grantId]);
  await assert.rejects(restored.info(), { status: 401 });
  await stop();
  await start("off");
  assert.equal(JSON.parse(await local(args, JSON.stringify(fixture()), 1)).error.code, "PAIR_DISABLED");
  await stop();
  await symlink("missing", sock);
  await start();
  assert.equal(JSON.parse(await local(["list"], "", 1)).error.code, "PAIR_FORBIDDEN");
  assert.ok((await lstat(sock)).isSymbolicLink());
  assert.ok(!logs.join("").includes(saved.token));
  console.log("Linux socket, stdio, HTTP, restart, revoke, disabled policy and symlink checks passed");
} finally {
  await stop();
  await rm(root, { recursive: true, force: true });
}
