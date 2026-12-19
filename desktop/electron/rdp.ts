import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { writeFile, unlink } from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { probeRdpTlsFingerprint } from "vps-agent-gateway/rdp";
import type { DesktopStatus } from "vps-agent-gateway/protocol";
import { check, Fault, Store } from "./store";
import { forward, type Gateway } from "./tunnel";
import type { NodeConfig, View } from "../shared";
import { publicInfo } from "../profiles";

export function ready(d?: DesktopStatus) {
  check(d, "RDP_UNSUPPORTED");
  check(
    d.installed === true &&
      d.status === "ready" &&
      d.ready === true &&
      d.protocol === "rdp" &&
      d.listenHost === "127.0.0.1" &&
      d.port === 3389,
    d.status === "unconfigured" ? "RDP_SETUP" : "RDP_UNAVAILABLE",
  );
  check(d.certificateFingerprint && /^[a-f0-9]{64}$/.test(d.certificateFingerprint), "RDP_CERT");
  return d.certificateFingerprint;
}
export function fileBody(port: number, user?: string) {
  check(!user || /^[a-zA-Z0-9_.@-]{1,128}$/.test(user), "RDP_USER");
  return Buffer.from(
    "\uFEFFfull address:s:127.0.0.1:" +
      port +
      "\r\n" +
      (user ? "username:s:" + user + "\r\n" : "") +
      "authentication level:i:2\r\nprompt for credentials:i:1\r\nredirectdrives:i:0\r\n",
    "utf16le",
  );
}
type Confirm = (node: NodeConfig, value: string, prior?: string) => Promise<boolean>;
export class Desktop {
  private lifetime?: AbortController;
  private closing?: Promise<void>;
  constructor(
    private store: Store,
    private view: View,
    private notify: () => void,
    private confirm: Confirm,
    private open = forward,
    private probe = probeRdpTlsFingerprint,
    private launch = spawn,
  ) {}
  async start(
    g: Gateway,
    only: boolean,
    embedded?: (port: number, signal: AbortSignal, dispose: () => Promise<void>) => Promise<void>,
  ) {
    check(!this.lifetime, "RDP_BUSY");
    const node = this.view.config;
    check(!only || node.rdpLocalPort, "PORT");
    const active = (this.lifetime = new AbortController());
    this.view.desktopError = undefined;
    this.view.rdp = { stage: "checking" };
    this.notify();
    let file: string | undefined;
    let tunnel: Awaited<ReturnType<typeof forward>> | undefined;
    const release = async () => {
      if (this.lifetime !== active) return;
      active.abort();
      await tunnel?.close();
      if (file) await unlink(file).catch(() => {});
      this.lifetime = undefined;
      this.view.rdp = undefined;
      this.notify();
    };
    const dispose = () =>
      (this.closing ??= Promise.resolve()
        .then(release)
        .finally(() => (this.closing = undefined)));
    active.signal.addEventListener("abort", () => queueMicrotask(() => void dispose()), { once: true });
    try {
      const info = await g.request((c, s) => c.info(AbortSignal.any([s, active.signal])));
      active.signal.throwIfAborted();
      this.view.info = publicInfo(info);
      const expected = ready(info.desktop);
      const link = (tunnel = await this.open(node, 3389, active.signal, node.rdpLocalPort));
      link.signal.addEventListener(
        "abort",
        () => {
          if (!active.signal.aborted && this.lifetime === active) {
            this.view.desktopError =
              link.signal.reason instanceof Fault ? link.signal.reason.message : "RDP_CLOSED";
            if (this.view.desktopCheck?.status === "ok") this.view.desktopCheck = undefined;
          }
          void dispose();
        },
        { once: true },
      );
      const actual = await this.probe({ port: link.port, signal: link.signal, timeoutMs: 6000 }).catch(() => {
        throw new Fault("RDP_TLS");
      });
      check(actual === expected, "RDP_CERT");
      if (this.view.desktopCheck?.status === "failed") this.view.desktopCheck = undefined;
      const prior = this.store.records.get(node.id)?.fingerprint;
      if (prior !== actual) {
        check(await this.confirm(node, actual, prior), "DECLINED");
        link.signal.throwIfAborted();
        this.store.save(node, actual);
      }
      link.signal.throwIfAborted();
      if (embedded) {
        await embedded(link.port, link.signal, dispose);
        link.signal.throwIfAborted();
        this.notify();
        return;
      }
      this.view.rdp = { port: link.port, stage: "forwarded" };
      this.notify();
      if (only) return;
      const path = join(this.store.dir, "session-" + randomUUID() + ".rdp");
      await writeFile(path, fileBody(link.port, info.desktop?.username), { flag: "wx", mode: 0o600 });
      file = path;
      if (link.signal.aborted) {
        await unlink(path).catch(() => {});
        link.signal.throwIfAborted();
      }
      const mac = process.platform === "darwin";
      const child = this.launch(
        mac ? "/usr/bin/open" : join(process.env.SystemRoot ?? "C:/Windows", "System32/mstsc.exe"),
        mac ? ["-a", "Windows App", path] : [path],
        { stdio: "ignore" },
      );
      child.once("exit", (code) => {
        if (!mac || code) void dispose();
      });
      await once(child, "spawn").catch(() => {
        throw new Fault("RDP_LAUNCH");
      });
      link.signal.throwIfAborted();
      this.view.rdp = { port: link.port, stage: "opened" };
      this.notify();
    } catch (e) {
      if (!active.signal.aborted && e instanceof Fault && e.message !== "DECLINED") {
        this.view.desktopError = e.message;
        if (
          (e.message.startsWith("SSH_") || e.message.startsWith("VPB_")) &&
          this.view.desktopCheck?.status === "ok"
        )
          this.view.desktopCheck = undefined;
      }
      await dispose();
      throw e;
    }
  }
  async stop() {
    this.lifetime?.abort();
    await Promise.resolve();
    await this.closing;
  }
}
