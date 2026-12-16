import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { once } from "node:events";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { VagClient, VagClientError } from "vps-agent-gateway/client";
import { poolFor } from "./vpb";
import { isVpb, viaProxy, type NodeConfig } from "../shared";
import { Fault, check } from "./store";
import { quotePath } from "./ssh-proxy";

const host = "127.0.0.1";
export const ssh =
  process.platform === "win32" ? join(process.env.SystemRoot!, "System32/OpenSSH/ssh.exe") : "/usr/bin/ssh";
let trustRoot: string;
export function setTrustRoot(dir: string) {
  trustRoot = dir;
}
export function trustFile(node: NodeConfig) {
  check(trustRoot && node.sshUser, "HOST_KEY");
  const hash = createHash("sha256")
    .update(node.sshAlias.toLowerCase() + ":" + node.sshPort)
    .digest("hex");
  return join(trustRoot, "host-" + hash);
}
export function options(node: NodeConfig, channel: "gateway" | "desktop" = "gateway", candidate?: string) {
  if (candidate) check(node.sshUser, "HOST_KEY");
  const args = [
    "-F",
    node.sshUser ? "none" : join(homedir(), ".ssh", "config"),
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    candidate ? "StrictHostKeyChecking=accept-new" : "StrictHostKeyChecking=yes",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ConnectTimeout=16",
    "-o",
    "ServerAliveInterval=10",
    "-o",
    "ServerAliveCountMax=3",
    "-o",
    "Compression=no",
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-o",
    "ControlPersist=no",
    "-o",
    "ForkAfterAuthentication=no",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ForwardX11=no",
  ];
  if (node.sshUser) {
    args.push(
      "-l",
      node.sshUser,
      "-p",
      String(node.sshPort),
      "-o",
      "GlobalKnownHostsFile=none",
      "-o",
      "UpdateHostKeys=no",
      "-o",
      "CheckHostIP=no",
      "-o",
      "HashKnownHosts=no",
      "-o",
      "UserKnownHostsFile=" + quotePath(candidate ?? trustFile(node)),
    );
    if (candidate)
      args.push(
        "-o",
        "PreferredAuthentications=none",
        "-o",
        "PubkeyAuthentication=no",
        "-o",
        "IdentityAgent=none",
        "-o",
        "IdentityFile=none",
        "-N",
      );
    else if (node.identityFile) {
      try {
        check(statSync(node.identityFile).isFile());
      } catch {
        throw new Fault("SSH_IDENTITY");
      }
      args.push("-o", "IdentitiesOnly=yes", "-i", node.identityFile);
    }
  }
  const env = { ...process.env };
  delete env.VAG_VPB_PORT;
  delete env.VAG_SSH_PROXY;
  delete env.VAG_SSH_TARGET;
  if (viaProxy(node, channel)) {
    const pool = poolFor(node, channel);
    if (pool) env.VAG_VPB_PORT = String(pool.port);
    else {
      check(node.sshProxyUrl, "PROXY_CONFIG");
      env.VAG_SSH_PROXY = node.sshProxyUrl;
      env.VAG_SSH_TARGET = node.sshProxyTarget || "";
    }
    // Keep user fields out of the command template. The child validates both proxy and target.
    env.ELECTRON_RUN_AS_NODE = "1";
    args.push(
      "-o",
      "ProxyCommand=" +
        quotePath(process.execPath) +
        " " +
        quotePath(join(__dirname, "bridge.cjs")) +
        ' "%h" %p',
    );
  }
  return { args, env };
}
export function sshError(message: string, node: NodeConfig, channel: "gateway" | "desktop" = "gateway") {
  if (/host key verification|identification has changed|no .*host key is known/i.test(message))
    return new Fault("HOST_KEY");
  if (/permission denied/i.test(message)) return new Fault("SSH_KEY");
  if (/cannot listen|forwarding failed|address already in use/i.test(message)) return new Fault("PORT");
  return new Fault(viaProxy(node, channel) ? (isVpb(node) ? "VPB_DOWN" : "SSH_PROXY") : "SSH_DOWN");
}
export function remote(node: NodeConfig, action: "token" | "ipv4", signal: AbortSignal): Promise<string> {
  const { args, env } = options(node);
  const command =
    action === "token"
      ? `sed -n 's/^VAG_TOKEN=//p' "$HOME/.vag/env"`
      : "curl -q -4 --noproxy '*' --proto '=https' --fail --silent --max-time 12 https://api.ipify.org/";
  return new Promise((resolve, reject) => {
    execFile(
      ssh,
      [...args, "-o", "ClearAllForwardings=yes", node.sshAlias, command],
      { signal, env, windowsHide: true, timeout: 30000, maxBuffer: 16384 },
      (err, out, stderr) => {
        if (err) reject(sshError(stderr, node));
        else if (action === "token" && !/^[A-Za-z0-9._~+/-]+=*$/.test(out.trim())) reject(new Fault("TOKEN"));
        else resolve(out.trim());
      },
    );
  });
}

export async function reserve(port = 0) {
  const server = createServer();
  try {
    server.listen({ host, port, exclusive: true });
    await once(server, "listening");
    return (server.address() as { port: number }).port;
  } catch {
    throw new Fault("PORT");
  } finally {
    if (server.listening) await new Promise<void>((r) => server.close(() => r()));
  }
}
export type Forward = { port: number; signal: AbortSignal; close: () => Promise<void> };
export async function forward(
  node: NodeConfig,
  dest: 8000 | 3389 | "socks",
  parent: AbortSignal,
  fixed?: number,
): Promise<Forward> {
  const port = await reserve(fixed);
  parent.throwIfAborted();
  const channel = dest === 3389 ? "desktop" : "gateway";
  const lease = await poolFor(node, channel)?.acquire(parent);
  try {
    parent.throwIfAborted();
    const signal = lease ? AbortSignal.any([parent, lease.dead]) : parent;
    const pipe = await startForward(node, dest, channel, signal, port);
    void pipe.closed.then(() => lease?.release());
    return {
      port,
      signal: pipe.signal,
      close: async () => {
        await pipe.close();
        await lease?.release();
      },
    };
  } catch (e) {
    await lease?.release();
    throw e;
  }
}
async function startForward(
  node: NodeConfig,
  dest: 8000 | 3389 | "socks",
  channel: "desktop" | "gateway",
  parent: AbortSignal,
  port: number,
) {
  parent.throwIfAborted();
  const { args, env } = options(node, channel);
  const route =
    dest === "socks" ? ["-D", host + ":" + port] : ["-L", host + ":" + port + ":" + host + ":" + dest];
  const child = spawn(ssh, [...args, "-v", "-N", ...route, node.sshAlias], {
    windowsHide: true,
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  const ended = new AbortController();
  let diagnostic = "";
  const finish = () => ended.abort(sshError(diagnostic, node, channel));
  const closed = new Promise<void>((resolve) => {
    child.once("error", finish);
    child.once("close", () => {
      finish();
      resolve();
    });
  });
  const close = async () => {
    if (!ended.signal.aborted && !child.killed) child.kill();
    await closed;
  };
  const signal = AbortSignal.any([parent, ended.signal]);
  const limit = AbortSignal.any([signal, AbortSignal.timeout(26000)]);
  const stop = () => void close();
  parent.addEventListener("abort", stop, { once: true });
  void closed.then(() => parent.removeEventListener("abort", stop));
  try {
    // A successful TCP connect alone could be a different process occupying the chosen port.
    await new Promise<void>((resolve, reject) => {
      const fail = () => reject(limit.reason);
      limit.addEventListener("abort", fail, { once: true });
      child.stderr.setEncoding("utf8").on("data", (s: string) => {
        diagnostic = (diagnostic + s).slice(-8192);
        if (/cannot listen|forwarding failed|address already in use/i.test(diagnostic))
          reject(new Fault("PORT"));
        if (
          diagnostic.includes("Local forwarding listening on " + host + " port " + port + ".") &&
          /Entering interactive session/i.test(diagnostic)
        ) {
          limit.removeEventListener("abort", fail);
          resolve();
        }
      });
    });
    signal.throwIfAborted();
    return { port, signal, close, closed };
  } catch (e) {
    await close();
    if (e instanceof DOMException && e.name === "TimeoutError") throw sshError(diagnostic, node, channel);
    throw e;
  }
}

export class Gateway {
  private refreshing?: Promise<VagClient>;
  private current?: VagClient;
  blockedUntil = 0;
  constructor(
    public node: NodeConfig,
    public api: Forward,
    private readToken = remote,
  ) {}
  get signal() {
    return this.api.signal;
  }
  get client() {
    check(this.current, "SSH_DOWN");
    this.signal.throwIfAborted();
    return this.current;
  }
  refresh() {
    return (this.refreshing ??= this.readToken(this.node, "token", this.signal)
      .then((token) => {
        this.signal.throwIfAborted();
        return (this.current = new VagClient({ token, baseUrl: "http://" + host + ":" + this.api.port }));
      })
      .finally(() => (this.refreshing = undefined)));
  }
  async request<T>(fn: (c: VagClient, s: AbortSignal) => Promise<T>, write = false) {
    check(Date.now() >= this.blockedUntil, "AUTH_RATE_LIMIT");
    const execute = (c: VagClient) => fn(c, AbortSignal.any([this.signal, AbortSignal.timeout(24000)]));
    const client = this.client;
    try {
      try {
        return await execute(client);
      } catch (e) {
        if (!(e instanceof VagClientError) || e.status !== 401) throw e;
        if (this.current === client) await this.refresh();
        if (write) throw new Fault("CHECK_RESULT");
        return await execute(this.client);
      }
    } catch (e) {
      if (e instanceof VagClientError && e.status === 429)
        this.blockedUntil = Date.now() + 1000 * (e.retryAfter ?? 30);
      throw e;
    }
  }
  async close() {
    this.current = undefined;
    await this.api.close();
  }
}
