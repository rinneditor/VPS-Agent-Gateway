import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NativeCreate, PermissionMode } from "../sdk/protocol.js";
import { supportedNativeVersion } from "../sdk/protocol.js";
import { withResponsesRelay } from "./api-relay.js";
import { codexControl } from "./codex-control.js";
import { codexRpc } from "./codex-rpc.js";
import { BASE_ENV, BWRAP, HOME, namespace, providerArgs, type CodexRuntime } from "./isolated-codex.js";
import { nativeArgs, nativeRoot, unavailable, verifyNative, type ManagedNative, type NativeHost } from "./native.js";
import { prepareCodexThread } from "./native-codex.js";
import { spawnManaged, type ManagedProcess } from "./process.js";

type Launch = Parameters<NativeHost["launch"]>[0];
const PORT = 18081;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

// Runs inside a new PID, network, user and mount namespace. Ports exist only
// there. Each endpoint and its single Unix stream disappear with this process.
const bootstrap = `
const net = require("node:net");
const fs = require("node:fs");
const {spawn} = require("node:child_process");
const args = process.argv.slice(1);
const role = args[0] === "app-server";
const fail = () => process.exit(1);
function bridge(a,b) {
  a.on("error", () => b.destroy()).on("close", () => b.destroy());
  b.on("error", () => a.destroy()).on("close", () => a.destroy());
  a.pipe(b).pipe(a);
}
const channel = () => net.connect("/run/native.sock").on("error", fail);
function launch() {
  const proc = spawn("/opt/codex", args, { stdio: role ? "inherit" : ["ignore","pipe","pipe"] });
  proc.on("error", fail).on("exit", code => process.exit(code ?? 1));
  if (role) return;
  let ready = false;
  function output(data) {
    if (!ready && data.toString().includes("ws://127.0.0.1:18081")) {
      ready = true;
      const local = net.connect(18081, "127.0.0.1").on("error", fail);
      local.once("connect", () => bridge(local, channel()));
    }
  }
  proc.stdout.on("data", output);
  proc.stderr.on("data", output);
}
if (role) {
  const outer = channel();
  const ws = net.createServer(client => { ws.close(); bridge(client, outer); });
  const model = net.createServer(client => bridge(client, net.connect("/run/responses.sock")));
  ws.on("error", fail).listen(18081, "127.0.0.1", () => model.on("error", fail).listen(18080, "127.0.0.1", launch));
} else {
  const st = fs.statSync("/workspace", {bigint:true});
  if (st.dev + ":" + st.ino !== process.env.VAG_EXPECT_ROOT || process.env.VAG_RUN_TICKET) fail();
  const nested = require("node:child_process").spawnSync("/usr/bin/bwrap",
    ["--unshare-user", "--unshare-pid", "--ro-bind", "/", "/", "--proc", "/proc", "/usr/bin/true"],
    { stdio: "ignore", timeout: 2500 });
  if (nested.status !== 0) fail();
  delete process.env.VAG_EXPECT_ROOT;
  launch();
}
`;

export class ReapedLaunchError extends Error {}

async function launch(runtime: CodexRuntime, spec: Launch, probe = false): Promise<ManagedNative> {
  const role = spec.part === "role";
  if (spec.cli !== "codex" || (role ? !probe && !spec.relay : !spec.target.root || !!spec.relay))
    throw new ReapedLaunchError();
  const controller = new AbortController();
  const signal = AbortSignal.any([spec.signal, controller.signal]);
  const server = createServer();
  let proc: ManagedProcess | undefined, channel: Socket | undefined;
  const rpc = codexRpc(line => proc!.writeInput!(line));
  let resolve!: (managed: ManagedNative) => void;
  const ready = new Promise<ManagedNative>(ok => { resolve = ok; });
  let stopped = false, root = spec.target.root;
  async function start(socket?: string, ticket?: string) {
    const dir = await mkdtemp(join(tmpdir(), "vag-n-"));
    try {
      const path = join(dir, "native.sock");
      if (Buffer.byteLength(path) >= 108) throw unavailable();
      server.maxConnections = 1;
      server.listen(path);
      await once(server, "listening", { signal });
      const args = namespace(runtime.executable);
      const env: NodeJS.ProcessEnv = { ...BASE_ENV };
      args.push("--ro-bind", path, "/run/native.sock");
      const cli = [...spec.args];
      if (role) {
        if (socket) args.push("--ro-bind", socket, "/run/responses.sock");
        args.push("--dir", HOME + "/.codex", "--dir", "/role", "--chdir", "/role");
        env.VAG_RUN_TICKET = ticket ?? randomBytes(32).toString("base64url");
        cli.push(...providerArgs, "-c", "sandbox_workspace_write.exclude_slash_tmp=true",
          "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true",
          "-c", "features.shell_snapshot=false", "-c", "check_for_update_on_startup=false");
      } else {
        const st = await lstat(root!, { bigint: true });
        if (!st.isDirectory() || !st.ino) throw unavailable("BINDING_CHANGED");
        env.VAG_EXPECT_ROOT = st.dev + ":" + st.ino;
        args.push(spec.mode === "plan" ? "--ro-bind" : "--bind", root!, "/workspace", "--chdir", "/workspace");
        cli[2] = "ws://127.0.0.1:" + PORT;
      }
      signal.throwIfAborted();
      const connected = once(server, "connection", { signal }).then(([socket]) => {
        server.close();
        channel = socket as Socket;
        channel.on("error", () => controller.abort());
        return channel;
      });
      void connected.catch(() => {});
      await runtime.check();
      signal.throwIfAborted();
      proc = spawnManaged({ bin: BWRAP, args: [...args, "/usr/bin/node", "-e", bootstrap, "--", ...cli],
        cwd: "/", env, signal, keepStdinOpen: true,
        onOutput: (stream, text) => { if (role && stream === "stdout") rpc.receive(text); } });
      const exited = proc.done.finally(() => rpc.close()).then(() => {});
      const socketStream = await Promise.race([connected, exited.then(() => { throw unavailable(); })]);
      if (role) await rpc.initialize();
      signal.throwIfAborted();
      resolve({
        channel: socketStream, exited, codexControl: role, appServer: role ? rpc : undefined,
        defaultModel: spec.relay?.model || undefined,
        loopbackPort: role ? PORT : undefined,
        async handshakeOnly(id, current) {
          return role && id === spec.leaseId && !signal.aborted && !current.aborted && !socketStream.destroyed;
        },
        async rpc(method, params) {
          const result = await rpc.call(method, params);
          if (method === "environment/info" && typeof result.cwd === "string") root = nativeRoot(result.cwd);
          return result;
        },
        async verify() {
          if (signal.aborted || socketStream.destroyed || !root) throw unavailable("ISOLATION_UNAVAILABLE");
          return { isolated: true, exclusive: true, accountFree: !role, permissionMode: spec.mode,
            workspaceKey: spec.target.workspaceKey, root, roots: [root], writeRoots: spec.mode === "plan" ? [] : [root] };
        },
        async stop() {
          controller.abort();
          await lifetime.catch(() => {});
          return stopped;
        },
      });
      await exited;
    } finally {
      controller.abort();
      rpc.close();
      channel?.destroy();
      if (server.listening) server.close();
      if (proc) await proc.stop().catch(() => {});
      stopped = !proc || await proc.reaped!();
      await rm(dir, { recursive: true, force: true });
    }
  }
  const lifetime = role && !probe ? withResponsesRelay(spec.relay!, signal, start) : start();
  return Promise.race([ready, lifetime.catch(() => {}).then(() => {
    if (!proc || stopped) throw new ReapedLaunchError();
    throw unavailable("CLEANUP_UNCONFIRMED");
  })]);
}

// Validate both real CLI halves with an empty project, no credentials, no
// Responses socket and no turn/start. Only advertise modes confirmed by Codex.
async function probeMode(runtime: CodexRuntime, mode: PermissionMode, root: string) {
  const timeout = AbortSignal.timeout(8000);
  const token = randomBytes(32).toString("base64url"), leaseId = randomUUID();
  const base = { version: 1, cli: "codex", transport: "codex-exec-ws", nodeId: "probe", bootId: "probe",
    runId: leaseId, bindingId: "probe", timeoutSec: 8, permissionMode: mode } as const;
  const a: NativeCreate = { ...base, remotePart: "role", profileId: "probe", profileInstanceId: "probe",
    workspaceKey: "probe", workspaceRootDigest: digest("file:///workspace") };
  const b: NativeCreate = { ...base, remotePart: "executor", vpsWorkspace: "probe", execAuthDigest: digest(token) };
  const common = { cli: "codex", mode, signal: timeout, leaseId } as const;
  const target = { workspaceKey: "probe" };
  let executor: ManagedNative | undefined, role: ManagedNative | undefined;
  let gate: ReturnType<typeof codexControl> | undefined;
  try {
    executor = await launch(runtime, { ...common, part: "executor", args: nativeArgs(b), target: { ...target, root } }, true);
    await verifyNative(executor, b, { ...target, root }, leaseId, timeout);
    role = await launch(runtime, { ...common, part: "role", args: nativeArgs(a), target }, true);
    gate = codexControl(role.channel, executor.channel, token, () => role!.channel.destroy());
    const { env } = await verifyNative(role, a, target, leaseId, timeout, token);
    gate.promote();
    await prepareCodexThread(role.appServer!, {}, timeout, env!, mode);
  } finally {
    gate?.close();
    const results = await Promise.all([role?.stop(false), executor?.stop(false)]);
    if (results.includes(false)) throw unavailable("CLEANUP_UNCONFIRMED");
  }
}

export async function isolatedNativeCodex(runtime: CodexRuntime, roles: boolean, workspaces: boolean): Promise<NativeHost> {
  if (!supportedNativeVersion("codex", runtime.info.version) || (!roles && !workspaces)) throw unavailable();
  const root = await mkdtemp(join(tmpdir(), "vag-probe-"));
  const permissions: PermissionMode[] = [];
  try {
    for (const mode of ["plan", "default", "auto"] as const) {
      try { await probeMode(runtime, mode, root); permissions.push(mode); }
      catch (error) {
        if (mode === "plan" || (error as { code?: string }).code === "CLEANUP_UNCONFIRMED") throw error;
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
  const supported = (cli: string, part: string) => cli === "codex" && (part === "role" ? roles : workspaces);
  return {
    async probe(cli, part) {
      if (!supported(cli, part)) throw unavailable();
      await runtime.check();
      return { version: runtime.info.version, handshake: true, controlledHandshake: true, verifiedPermissions: permissions,
        permissions, isolated: true, groupCleanup: true, networkBound: true, workspaceBound: true, noCredentials: part === "executor" };
    },
    async launch(spec) {
      if (!supported(spec.cli, spec.part) || !permissions.includes(spec.mode)) throw new ReapedLaunchError();
      return launch(runtime, spec);
    },
  };
}
