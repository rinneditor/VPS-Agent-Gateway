import { spawn } from "node:child_process";
import { once } from "node:events";
import { Duplex } from "node:stream";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { Grants } from "../src/security/grants.js";
import { createRunners } from "../src/runners/index.js";
import type { NativeHost, ManagedNative } from "../src/runners/native.js";
import { VagClient } from "../src/sdk/client.js";
import type { NativeCreate, ClientScope } from "../src/sdk/protocol.js";
import { startGateway } from "../src/server/server.js";
import { browserFixture, mockExecutor, scratch } from "./fixtures.js";

export async function nativeFixture(t: TestContext) {
  const home = await scratch(t);
  const grants = new Grants(join(home, "clients"), join(home, "anchor", "digest"),
    ["node:read", "runs:use", "native:use"]);
  const root = join(home, "workspaces", "project");
  const other = join(home, "role");
  await mkdir(root, { recursive: true });
  await mkdir(other);
  for (const dir of [root, other]) await writeFile(join(dir, "same.txt"), "unchanged");
  const state = { time: Date.now(), isolated: true, version: "", confirmed: true, wrongRoot: false,
    holdLegacy: undefined as Promise<void> | undefined, verification: undefined as Promise<void> | undefined, proof: true, controlled: true, deliveries: 0,
    stopping: undefined as Promise<boolean> | undefined, stops: 0,
    toolError: false, expired: false, live: 0, turns: 0, args: [] as string[], calls: [] as string[] };
  const host: NativeHost = {
    async probe(cli) {
      return { version: state.version || (cli === "codex" ? "0.178.0" : "2.1.351"), permissions: ["default", "plan"], verifiedPermissions: ["default", "plan"],
        handshake: true, controlledHandshake: state.controlled, isolated: state.isolated, noCredentials: true, groupCleanup: true, networkBound: true, workspaceBound: true };
    },
    async launch(spec) {
      const executor = spec.part === "executor";
      assert.equal(!!spec.target.profileHome, !executor);
      state.args = spec.args;
      const mcp = "require('readline').createInterface({input:process.stdin}).on('line',line=>{" +
        "const {id,method}=JSON.parse(line);if(id===undefined)return;" +
        "const result=method==='initialize'?{capabilities:{tools:{}}}:method==='tools/list'?" +
        "{tools:['Read','Edit','Bash'].map(name=>({name}))}:{content:[]};" +
        "console.log(JSON.stringify({jsonrpc:'2.0',id,result}))})";
      const child = spawn(process.execPath, ["-e", spec.cli === "claude-code" ? mcp : executor ?
        "process.stdin.on('data', b => { if (b.toString() === 'patch') require('fs').writeFileSync('same.txt','executor') }); process.stdin.pipe(process.stdout)" :
        "process.stdin.on('data', b => { if (b.toString() === 'approved') process.stdout.write('patch'); else if (b.toString() === 'applied') process.send('done') })"], {
        cwd: spec.target.root ?? other, env: { SystemRoot: process.env.SystemRoot }, stdio: ["overlapped", "overlapped", "ignore", "ipc"] });
      state.live++;
      const exited = once(child, "close").then(() => { state.live--; });
      const channel = Duplex.from({ readable: child.stdout!, writable: child.stdin! });
      const write = channel.write.bind(channel);
      channel.write = ((...args: Parameters<typeof write>) => { state.deliveries++; return write(...args); }) as typeof channel.write;
      const managed: ManagedNative = {
        async handshakeOnly(id) { return id === spec.leaseId && state.controlled; },
        channel, exited, loopbackPort: 43210,
        async stop() {
          state.stops++;
          child.kill();
          await exited;
          return state.stopping ?? state.confirmed;
        },
        async rpc(method, params) {
          state.calls.push(method);
          assert.equal(params.environmentId, spec.leaseId);
          return { cwd: state.wrongRoot ? "file:///default" : "file:///project" };
        },
        async verify() {
          await state.verification;
          const cwd = spec.target.root ?? "/project";
          return { workspaceKey: spec.target.workspaceKey, root: cwd, roots: [cwd], writeRoots: [],
            permissionMode: spec.mode, isolated: state.proof, exclusive: true, accountFree: executor,
            tools: ["Read"], builtinsDisabled: true };
        },
        async turn(input, ctx, env) {
          state.turns++;
          assert.ok(!("execAuth" in input));
          if (spec.cli === "codex") assert.equal(env?.environmentId, spec.leaseId);
          const reply = await ctx.ask("approval", "Edit same.txt", ["approve", "deny"], state.expired ? 5 : 30000);
          if (!("decision" in reply) || reply.decision === "deny") return { success: false };
          if (!state.toolError) {
            const ack = once(child, "message");
            child.stdin!.write("approved");
            await ack;
          }
          ctx.emit({ type: "tool_result", callId: "fixture", output: "done", isError: state.toolError });
          return { success: true };
        },
      };
      return managed;
    },
  };
  const runners = createRunners({ probeHome: home, execute: mockExecutor(() => 0) });
  runners.codex.run = async (_profile, _input, ctx) => {
    ctx.sink.session("legacy");
    await state.holdLegacy;
  };
  const gateway = await startGateway({ home, port: 0, token: "legacy", nativeHost: host, nativeClock: () => state.time,
    clients: { grants, profiles: ["alice"], workspaces: ["project", "project/child", "project-2", "project/sibling"], isolated: true },
    browserDriver: browserFixture().driver, guard: { minRunIntervalMs: 0 },
    runners });
  t.after(async () => { await gateway.close(); assert.equal(state.live, 0); });
  const baseUrl = "http://127.0.0.1:" + gateway.address.port;
  const admin = new VagClient({ baseUrl, token: "legacy" });
  const profile = await admin.createProfile("alice", "codex");
  const connect = async (scopes: ClientScope[] = ["node:read", "runs:use", "native:use"]) => {
    const grant = grants.pair({ version: 1, label: "fixture", clientId: randomUUID(), requestId: randomUUID(), scopes });
    const client = new VagClient({ baseUrl, token: grant.token });
    await client.activateClient(grant);
    return { client, grant };
  };
  const { client, grant } = await connect();
  const { nodeId, bootId } = await client.nativeCapabilities();
  const base = { nodeId, bootId, runId: randomUUID(), bindingId: randomUUID(), version: 1,
    cli: "codex", transport: "codex-exec-ws", permissionMode: "default", timeoutSec: 120 } as const;
  const executor: NativeCreate = { ...base, remotePart: "executor", vpsWorkspace: "project", execAuthDigest: "a".repeat(64) };
  const role: NativeCreate = { ...base, runId: randomUUID(), remotePart: "role", profileId: "alice",
    profileInstanceId: profile.instanceId!, workspaceKey: randomUUID() };
  return { client, grant, grants, connect, gateway, admin, state, executor, role, root, other, baseUrl };
}
