import { VagClientError } from "vps-agent-gateway/client";
import type { CliId, ProfileSummary } from "vps-agent-gateway/protocol";
import { profileKey, type View, type NodeConfig } from "../shared";
import { probeRoute } from "./route";
import { forward, Gateway } from "./tunnel";
import { check, Fault } from "./store";

export function errorCode(e: unknown) {
  if (e instanceof Fault) return e.message;
  if (e instanceof VagClientError && /^[A-Z_]{1,48}$/.test(e.code)) return e.code;
  return "CONNECTION";
}
export const interval = (visible: boolean, urgent: boolean) => (urgent ? 1200 : visible ? 5000 : 30000);
export function unchanged(rows: ProfileSummary[], key: string) {
  const row = rows.find((p) => profileKey(p) === key);
  check(row, "PROFILE_CHANGED");
  return row;
}
export class Monitor {
  view: View;
  link?: Gateway;
  private active?: AbortController;
  private connecting?: Promise<Gateway>;
  private refreshing?: Promise<void>;
  private poll?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private attempts = 0;
  private revision = 0;
  private checking = new Map<string, Promise<void>>();
  private route?: AbortController;
  private stamp = 0;
  elapsed = 0;
  step = "idle";
  constructor(
    config: NodeConfig,
    public notify: () => void,
    private visible: () => boolean,
    private open = forward,
    private make = (c: NodeConfig, f: Awaited<ReturnType<typeof forward>>) => new Gateway(c, f),
  ) {
    this.view = { config, state: "offline", auth: {}, cancelling: [] };
  }
  onDesktop?: (installed: boolean) => void;
  private discovery?: AbortController;
  setDesktop(installed: boolean) {
    this.view.desktopAvailable = installed;
    this.onDesktop?.(installed);
  }
  cancelDiscovery() {
    this.discovery?.abort();
  }
  async discoverDesktop() {
    if (this.discovery || this.view.state !== "offline" || this.view.desktopAvailable !== undefined) return;
    const controller = (this.discovery = new AbortController());
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
    try {
      const pipe = await this.open(this.view.config, 8000, signal);
      try {
        signal.throwIfAborted();
        const gateway = this.make(this.view.config, pipe);
        await gateway.refresh();
        const info = await gateway.request((c, s) => c.info(s));
        if (!signal.aborted && info.desktop && this.view.desktopAvailable === undefined) {
          this.setDesktop(info.desktop.status !== "unconfigured");
          this.notify();
        }
      } finally {
        await pipe.close();
      }
    } catch {
      // An unreachable gateway says nothing about whether a desktop is installed.
    } finally {
      this.discovery = undefined;
    }
  }
  private schedule(task: () => void, ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(task, ms);
  }
  private lost(life: AbortController, err: unknown) {
    if (life !== this.active || life.signal.aborted) return;
    this.drop();
    const code = err instanceof VagClientError && err.status === 404 ? "GATEWAY_API_MISSING" : errorCode(err);
    this.view.error = code;
    if (
      [
        "VPB_CONFIG",
        "VPB_CORE",
        "HOST_KEY",
        "SSH_KEY",
        "TOKEN",
        "UNAUTHORIZED",
        "PORT",
        "AUTH_RATE_LIMIT",
        "GATEWAY_API_MISSING",
      ].includes(code)
    ) {
      this.view.state = "paused";
    } else {
      this.view.state = "retry";
      this.schedule(
        () => void this.connect().catch(() => {}),
        Math.min(60000, 1500 * 2 ** this.attempts++) + Math.random() * 600,
      );
    }
    this.notify();
  }
  connect(): Promise<Gateway> {
    this.cancelDiscovery();
    if (this.connecting) return this.connecting;
    if (this.link && this.view.state === "online") return Promise.resolve(this.link);
    clearTimeout(this.timer);
    const life = (this.active = new AbortController());
    const node = this.view.config;
    this.stamp = Date.now();
    this.step = "ssh";
    this.view.state = "connecting";
    this.view.error = undefined;
    this.notify();
    this.connecting = (async () => {
      try {
        const pipe = await this.open(node, 8000, life.signal);
        if (life.signal.aborted) {
          await pipe.close();
          throw new Fault("DISCONNECTED");
        }
        const g = (this.link = this.make(node, pipe));
        pipe.signal.addEventListener("abort", () => this.lost(life, pipe.signal.reason), { once: true });
        this.step = "token";
        await g.refresh();
        this.step = "api";
        await this.load(g);
        g.signal.throwIfAborted();
        this.elapsed = Date.now() - this.stamp;
        this.step = "ready";
        this.view.state = "online";
        this.attempts = 0;
        this.arm();
        this.notify();
        return g;
      } catch (e) {
        this.lost(life, e);
        throw e;
      } finally {
        if (this.active === life) this.connecting = undefined;
      }
    })();
    return this.connecting;
  }
  private async timedRuns(g: Gateway) {
    const start = performance.now();
    const { runs } = await g.request((c, s) => c.listRuns(s));
    return { runs, gatewayMs: Math.max(1, Math.round(performance.now() - start)) };
  }
  private async load(g: Gateway) {
    const revision = ++this.revision;
    const [info, { profiles }, { runs, gatewayMs }] = await Promise.all([
      g.request((c, s) => c.info(s)),
      g.request((c, s) => c.listProfiles(s)),
      this.timedRuns(g),
    ]);
    g.signal.throwIfAborted();
    check(this.link === g && revision === this.revision, "DISCONNECTED");
    const auth = Object.fromEntries(
      Object.entries(this.view.auth).filter(([k]) => profiles.some((p) => profileKey(p) === k)),
    );
    if (info.desktop) this.setDesktop(info.desktop.status !== "unconfigured");
    Object.assign(this.view, { info, profiles, runs, auth, gatewayMs, last: Date.now(), error: undefined });
    this.mark(runs);
    this.notify();
  }
  refresh() {
    if (!this.link || this.view.state !== "online") return this.connect().then(() => {});
    const g = this.link;
    return (this.refreshing ??= this.load(g).finally(() => {
      if (g === this.link) this.refreshing = undefined;
    }));
  }
  private mark(runs: NonNullable<View["runs"]>) {
    this.view.runs = runs;
    this.view.cancelling = this.view.cancelling.filter((k) =>
      runs.some((r) => r.runId + ":" + r.startedAt === k),
    );
  }
  arm() {
    if (this.view.state !== "online" || !this.link) return;
    this.schedule(
      () => void this.tick(),
      Math.max(this.link.blockedUntil - Date.now(), interval(this.visible(), !!this.view.cancelling.length)),
    );
  }
  tick() {
    const g = this.link,
      life = this.active;
    if (!g || !life) return;
    const revision = this.revision;
    return (this.poll ??= this.timedRuns(g)
      .then(({ runs, gatewayMs }) => {
        if (g !== this.link || revision !== this.revision) return;
        this.mark(runs);
        this.view.gatewayMs = gatewayMs;
        this.view.last = Date.now();
        this.view.error = undefined;
        this.notify();
      })
      .catch((e) => {
        if (g !== this.link || revision !== this.revision) return;
        if (e instanceof VagClientError && e.status === 429) {
          this.view.gatewayMs = undefined;
          this.view.error = errorCode(e);
          this.notify();
        } else this.lost(life, e);
      })
      .finally(() => {
        if (this.link === g) {
          this.poll = undefined;
          this.arm();
        }
      }));
  }
  private drop() {
    this.view.gatewayMs = undefined;
    const link = this.link;
    this.link = undefined;
    this.revision++;
    const active = this.active;
    this.active = undefined;
    this.connecting = undefined;
    this.refreshing = undefined;
    this.poll = undefined;
    this.checking.clear();
    clearTimeout(this.timer);
    active?.abort();
    return link?.close();
  }
  cancelRoute() {
    this.route?.abort();
    this.route = undefined;
    this.view.desktopCheck = undefined;
  }
  async checkRoute(probe = probeRoute) {
    if (this.route) return;
    const run = (this.route = new AbortController());
    const current = (this.view.desktopCheck = { status: "checking" as const, protocol: this.view.vpbActive });
    this.notify();
    try {
      const ms = await probe(this.view.config, run.signal);
      if (this.route !== run) return;
      this.view.desktopCheck = {
        status: "ok",
        ms,
        at: Date.now(),
        ...(current.protocol ? { protocol: current.protocol } : {}),
      };
      if (
        this.view.desktopError?.startsWith("SSH_") ||
        this.view.desktopError === "VPB_DOWN" ||
        this.view.desktopError === "HOST_KEY"
      )
        this.view.desktopError = undefined;
    } catch (e) {
      if (this.route !== run) return;
      this.view.desktopCheck = { status: "failed", code: errorCode(e), at: Date.now() };
    } finally {
      if (this.route === run) {
        this.route = undefined;
        this.notify();
      }
    }
  }
  async stop() {
    this.cancelDiscovery();
    this.cancelRoute();
    this.view.desktopError = undefined;
    this.view.state = "offline";
    this.view.error = undefined;
    await this.drop();
    this.notify();
  }
  get gateway() {
    check(this.link && this.view.state === "online", "DISCONNECTED");
    return this.link;
  }
  async verify(key: string) {
    const pending = this.checking.get(key);
    if (pending) return pending;
    const g = this.gateway;
    check(this.checking.size < 2, "PROFILE_BUSY");
    const p = unchanged(this.view.profiles ?? [], key);
    delete this.view.auth[key];
    this.notify();
    const checkAuth = g
      .request((c, s) => c.authStatus(p.id, s))
      .then(async (auth) => {
        const result = await g.request((c, s) => c.listProfiles(s));
        unchanged(result.profiles, key);
        if (this.link === g) {
          this.view.profiles = result.profiles;
          this.view.auth[key] = auth;
          this.notify();
        }
      })
      .finally(() => {
        if (g === this.link) this.checking.delete(key);
      });
    this.checking.set(key, checkAuth);
    return checkAuth;
  }
  async idle(key: string) {
    const g = this.gateway;
    await this.load(g);
    const row = unchanged(this.view.profiles!, key);
    const b = this.view.info!.browser;
    check(
      !row.busy && !row.activeRunIds.length && (b.status === "stopped" || b.profileId !== row.id),
      "PROFILE_BUSY",
    );
    return row;
  }
  async change(action: string, key: string, cli?: CliId) {
    const g = this.gateway;
    try {
      if (action === "create") {
        await g.request((c, s) => c.createProfile(key, cli!, s), true);
        return;
      }
      const p = await this.idle(key);
      if (action === "delete") {
        check(p.instanceId && this.view.info?.capabilities?.includes("idle-delete"), "NEED_UPDATE");
        await g.request((c, s) => c.deleteIdleProfile(p.id, p.instanceId!, s), true);
      } else if (action === "logout")
        await g.request((c, s) => c.logout(p.id, { clearBrowserCache: true }, s), true);
      else if (action === "clear")
        await g.request((c, s) => c.stopBrowser(s, { profileId: p.id, clearCache: true }), true);
      if (action !== "clear") delete this.view.auth[key];
    } finally {
      if (g === this.link) await this.load(g);
    }
  }
  async cancel(id: string, startedAt: number) {
    const g = this.gateway,
      key = id + ":" + startedAt;
    check(!this.view.cancelling.includes(key), "CANCELLING");
    this.view.cancelling.push(key);
    this.notify();
    try {
      const { runs } = await g.request((c, s) => c.listRuns(s));
      check(
        runs.some((r) => r.runId === id && r.startedAt === startedAt),
        "RUN_NOT_FOUND",
      );
      await g.request((c, s) => c.cancel(id, s), true);
    } catch (e) {
      this.view.cancelling = this.view.cancelling.filter((k) => k !== key);
      throw e;
    } finally {
      if (this.link === g) this.arm();
    }
  }
}
