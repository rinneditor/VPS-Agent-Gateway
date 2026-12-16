import { X509Certificate, createHash } from "node:crypto";
import { isIPv4, createConnection } from "node:net";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { sshBinding, isVpb, viaProxy, type NodeConfig, type VpbProtocol } from "../shared";
import { check, Fault } from "./store";
import { reserve } from "./tunnel";
import { bootstrapVpb } from "./vpb-bootstrap";

type Protocol = Exclude<VpbProtocol, "auto">;
type Credential = { password: string; pin: string };
type Profile = Record<Protocol, Credential> & { server: string; port: number; sshPort: number };
const validPort = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v > 0 && v <= 65535;
const kinds = ["hysteria2", "anytls"] as const;

export function parseProfile(raw: string): Profile {
  try {
    const data = JSON.parse(raw);
    const { server, port, sshPort } = data;
    check(
      isIPv4(server) &&
        !/^0\.|^127\.|^169\.254\.|^2(?:2[4-9]|[3-5]\d)\./.test(server) &&
        validPort(port) &&
        validPort(sshPort),
    );
    const result = { server, port, sshPort } as Profile;
    for (const kind of kinds) {
      const { password, certificate } = data[kind];
      check(typeof password === "string" && /^[A-Za-z0-9_+=/-]{24,128}$/.test(password));
      check(
        typeof certificate === "string" && certificate.length < 8192 && !certificate.includes("PRIVATE KEY"),
      );
      const cert = new X509Certificate(certificate);
      check(Date.parse(cert.validFrom) <= Date.now() && Date.now() < Date.parse(cert.validTo));
      const pin = createHash("sha256")
        .update(cert.publicKey.export({ type: "spki", format: "der" }))
        .digest("base64");
      result[kind] = { password, pin };
    }
    return result;
  } catch {
    throw new Fault("VPB_CONFIG");
  }
}

// The only direct bootstrap is an explicit save / reimport. No reconnect can invoke it.
export async function importVpb(
  node: NodeConfig,
  signal: AbortSignal,
  setup?: Parameters<typeof bootstrapVpb>[2],
  progress?: Parameters<typeof bootstrapVpb>[3],
) {
  check(isVpb(node), "VPB_CONFIG");
  const { raw } = await bootstrapVpb(node, signal, setup, progress);
  parseProfile(raw);
  return JSON.stringify({ id: node.id, alias: sshBinding(node), raw });
}
export function openProfile(node: NodeConfig, unseal: () => string) {
  try {
    const { id, alias, raw } = JSON.parse(unseal());
    check(id === node.id && alias === sshBinding(node) && typeof raw === "string");
    return parseProfile(raw);
  } catch {
    throw new Fault("VPB_CONFIG");
  }
}
export function coreConfig(profile: Profile, kind: Protocol, port: number) {
  const { password, pin } = profile[kind];
  return {
    log: { disabled: true },
    inbounds: [{ type: "direct", tag: "ssh", listen: "127.0.0.1", listen_port: port, network: "tcp" }],
    outbounds: [
      {
        type: kind,
        tag: "vpb",
        server: profile.server,
        server_port: profile.port,
        password,
        tls: { enabled: true, server_name: profile.server, certificate_public_key_sha256: [pin] },
      },
    ],
    route: {
      rules: [
        {
          inbound: ["ssh"],
          action: "route",
          outbound: "vpb",
          override_address: "127.0.0.1",
          override_port: profile.sshPort,
        },
      ],
      final: "vpb",
    },
  };
}

function banner(port: number, signal: AbortSignal) {
  return new Promise<boolean>((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port, signal });
    let text = "";
    socket.on("error", () => {}).once("close", () => resolve(false));
    socket.on("data", (buf) => {
      text += buf.toString("ascii");
      if (text.includes("\n") || text.length > 255) {
        resolve(/^SSH-2\.0-[^\r\n]{1,240}\r?\n/.test(text));
        socket.destroy();
      }
    });
  });
}
type Core = { port: number; kind: Protocol; dead: AbortSignal; close: () => Promise<void> };
async function launch(
  profile: Profile,
  kind: Protocol,
  parent: AbortSignal,
  timeoutMs: number,
): Promise<Core> {
  const port = await reserve();
  parent.throwIfAborted();
  const child = spawn(join(__dirname, "VagProxyHost.exe"), [], {
    stdio: ["pipe", "ignore", "ignore"],
    windowsHide: true,
  });
  const dead = new AbortController();
  const closed = new Promise<void>((resolve) => {
    child.on("error", () => dead.abort(new Fault("VPB_CORE")));
    child.once("close", (code) => {
      dead.abort(new Fault(code === 6 ? "VPB_DOWN" : "VPB_CORE"));
      resolve();
    });
  });
  child.stdin.on("error", () => {});
  const close = async () => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 2000);
    await closed;
    clearTimeout(timer);
  };
  try {
    child.stdin.write(JSON.stringify(coreConfig(profile, kind, port)) + "\n");
    const signal = AbortSignal.any([parent, dead.signal, AbortSignal.timeout(timeoutMs)]);
    while (!signal.aborted) {
      // A stalled first TCP / QUIC exchange should not consume the entire startup budget.
      if (await banner(port, AbortSignal.any([signal, AbortSignal.timeout(4500)]))) {
        signal.throwIfAborted();
        return { port, kind, dead: dead.signal, close };
      }
      await wait(120, undefined, { signal });
    }
    throw new Fault("VPB_DOWN");
  } catch {
    const reason = dead.signal.reason;
    await close();
    throw reason instanceof Fault ? reason : new Fault("VPB_DOWN");
  }
}

export async function selectCore(
  mode: VpbProtocol,
  signal: AbortSignal,
  start: (kind: Protocol) => Promise<Core>,
) {
  const choices = mode === "auto" ? kinds : [mode];
  for (const kind of choices) {
    signal.throwIfAborted();
    try {
      return await start(kind);
    } catch (e) {
      if (!(e instanceof Fault) || e.message !== "VPB_DOWN") throw e;
    }
  }
  throw new Fault("VPB_DOWN");
}
type Session = { life: AbortController; users: number; pending: Promise<Core>; core?: Core };
export class VpbPool {
  private active?: Session;
  constructor(
    private factory: (signal: AbortSignal) => Promise<Core>,
    private update: (kind?: Protocol) => void,
  ) {}
  get port() {
    const core = this.active?.core;
    check(core && !core.dead.aborted, "VPB_DOWN");
    return core.port;
  }
  private forget(s: Session) {
    if (this.active === s) {
      this.active = undefined;
      this.update(undefined);
    }
  }
  async acquire(signal: AbortSignal) {
    signal.throwIfAborted();
    if (!this.active) {
      const life = new AbortController();
      const s: Session = { life, users: 0, pending: Promise.resolve().then(() => this.factory(life.signal)) };
      this.active = s;
      s.pending = s.pending
        .then(async (core) => {
          if (life.signal.aborted || core.dead.aborted) {
            await core.close();
            throw new Fault("VPB_DOWN");
          }
          s.core = core;
          core.dead.addEventListener("abort", () => this.forget(s), { once: true });
          this.update(core.kind);
          return core;
        })
        .catch((e) => {
          this.forget(s);
          throw e;
        });
    }
    const s = this.active;
    s.users++;
    let closing: Promise<void> | undefined;
    const release = () =>
      (closing ??= (async () => {
        signal.removeEventListener("abort", abort);
        if (--s.users === 0) {
          this.forget(s);
          s.life.abort();
          const core = await s.pending.catch(() => undefined);
          await core?.close();
        }
      })());
    const abort = () => void release();
    signal.addEventListener("abort", abort, { once: true });
    try {
      const core = await s.pending;
      signal.throwIfAborted();
      check(!core.dead.aborted, "VPB_DOWN");
      return { release, dead: core.dead };
    } catch (e) {
      await release();
      throw e;
    }
  }
}
const pools = new WeakMap<NodeConfig, VpbPool>();
export function bindVpb(node: NodeConfig, unseal: () => string, update: (kind?: Protocol) => void) {
  pools.set(
    node,
    new VpbPool(async (signal) => {
      const profile = openProfile(node, unseal);
      return selectCore(node.vpbProtocol ?? "auto", signal, (kind) =>
        launch(profile, kind, signal, node.vpbProtocol === "auto" && kind === "hysteria2" ? 8500 : 16000),
      );
    }, update),
  );
}
export function poolFor(node: NodeConfig, channel: "gateway" | "desktop") {
  if (!isVpb(node) || !viaProxy(node, channel)) return undefined;
  const pool = pools.get(node);
  check(pool, "VPB_CONFIG");
  return pool;
}
