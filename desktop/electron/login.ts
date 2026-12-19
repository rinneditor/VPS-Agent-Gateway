import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { VagClient } from "vps-agent-gateway/client";
import type { BrowserStreamEvent, BrowserInputRequest, LoginStreamEvent } from "vps-agent-gateway/protocol";
import { lineName, type Notice } from "../shared";
import { canUseRemote, isApiProfile } from "../profiles";
import { errorCode, Monitor } from "./monitor";
import { LocalLogin } from "./login-proxy";
import { check } from "./store";

type Phase = Extract<Notice, { type: "login" }>["phase"];
type Frame = Extract<BrowserStreamEvent, { type: "frame" }>;
export class Frames {
  pending?: Frame;
  current?: number;
  active?: string;
  constructor(private send: (evt: Notice) => void) {}
  push(e: BrowserStreamEvent) {
    if (e.type === "tabs") {
      this.active = e.tabs.find((t) => t.active)?.id;
      if (this.pending?.tabId !== this.active) this.pending = undefined;
      this.send({ type: "tabs", tabs: e.tabs.map(({ id, origin, active }) => {
        const url = URL.parse(origin);
        return { id, active, title: "", origin: url && /^https?:$/.test(url.protocol) ? url.origin : "" };
      }) });
    } else if (e.type === "frame" && e.tabId === this.active) {
      if (this.current !== undefined) this.pending = e;
      else {
        this.current = e.seq;
        this.send(e);
      }
    }
  }
  ack(seq: number) {
    if (this.current !== seq) return;
    this.current = undefined;
    const next = this.pending;
    this.pending = undefined;
    if (next) this.push(next);
  }
}
export function outcome(end: LoginStreamEvent, auth?: string): [Phase, string] {
  if (end.type === "succeeded" && end.auth.status === "authenticated" && auth === "authenticated")
    return ["success", "登录成功"];
  if (end.type === "failed" && ["BROWSER_CACHE_CLEAR_FAILED", "BROWSER_STOP_FAILED"].includes(end.code)) {
    return [
      "failure",
      (auth === "authenticated" ? "已登录" : "登录状态待确认") +
        "，浏览器清理失败。请关闭本窗口并在槽位菜单重试清理。",
    ];
  }
  if (end.type === "aborted")
    return ["failure", end.reason === "idle_timeout" ? "登录等待超时，请重新打开。" : "本轮登录已停止。"];
  return [
    "failure",
    end.type === "failed"
      ? "CLI 未确认登录，请检查授权结果后重新核验。"
      : "登录状态不一致，请在槽位中重新核验。",
  ];
}

export class Login {
  readonly cancel = new AbortController();
  readonly frames: Frames;
  private scoped?: VagClient;
  private local?: Pick<LocalLogin, "start" | "navigate" | "code" | "close">;
  private profile = "";
  private title = "";
  private task?: Promise<void>;
  private finished = false;
  constructor(
    readonly monitor: Monitor,
    readonly key: string,
    private remote: boolean | undefined,
    private dir: string,
    private send: (evt: Notice) => void,
    private makeLocal: (g: Monitor["gateway"], dir: string, cancel: AbortController) =>
      NonNullable<Login["local"]> = (g, dir, cancel) => new LocalLogin(g, dir, cancel),
  ) {
    this.frames = new Frames(send);
  }
  private report(phase: Phase, message: string) {
    this.send({ type: "login", title: this.title, remote: this.remote ?? true, phase, message });
  }
  private async watch(client: VagClient, signal: AbortSignal) {
    for (let i = 0; i < 4 && !signal.aborted; i++) {
      try {
        for await (const event of client.browserStream(signal)) {
          if (event.type === "closed" && event.reason === "browser_stream_failed") break;
          if (event.type === "closed") return;
          this.frames.push(event);
        }
      } catch (e) {
        const code = errorCode(e);
        if (["BROWSER_BUSY", "BROWSER_VIEWER_BUSY"].includes(code)) {
          this.report("failure", "已有其他窗口占用授权盒。请稍后重试。");
          this.cancel.abort();
          return;
        }
      }
      if (signal.aborted) return;
      await delay(750, undefined, { signal });
      const b = (await client.info(signal)).browser;
      if (b.status !== "running" || b.profileId !== this.profile || b.expiresAt <= Date.now()) return;
    }
    if (!signal.aborted) this.report("waiting", "画面暂时不可用，请等待 CLI 确认或关闭后重新核验。");
  }
  init() {
    if (this.remote !== undefined) return this.start();
    const p = this.monitor.account(this.key);
    this.send({ type: "login", title: this.monitor.view.config.name + " / " + p.id,
      phase: "choose", remote: true, remoteAvailable: canUseRemote(this.monitor.view.info), message: "选择登录位置" });
  }
  start(mode?: "remote-browser" | "client-proxy") {
    if (mode) {
      check(!this.task && this.remote === undefined, "LOGIN_CLOSED");
      this.remote = mode === "remote-browser";
    }
    check(this.remote !== undefined, "INVALID_INPUT");
    return (this.task ??= this.run());
  }
  private async run() {
    const m = this.monitor;
    const life = this.cancel.signal;
    const stopStream = new AbortController();
    let opened = false,
      loginStarted = false;
    let final: [Phase, string] = ["failure", "未能核验登录。请检查节点和槽位状态。"];
    try {
      const g = m.gateway;
      const signal = AbortSignal.any([life, g.signal, AbortSignal.timeout(620000)]);
      const p = await m.idle(this.key);
      signal.throwIfAborted();
      check(!isApiProfile(p), "API_CONFIGURED");
      this.profile = p.id;
      const info = m.view.info!;
      this.title =
        g.node.name +
        "  /  " +
        p.id +
        "  ·  " +
        (this.remote ? "授权盒 · " + lineName(g.node, "gateway") + " · " + info.timezone : "本机隔离浏览器");
      this.report("waiting", this.remote ? "正在启动远端浏览器…" : "正在核对本机浏览器与 VPS 出口…");
      let c = g.client;
      if (this.remote) {
        check(canUseRemote(info), "REMOTE_UNAVAILABLE");
        check(info.browser?.status === "stopped", "BROWSER_BUSY");
        if (info.capabilities?.includes("browser-session")) c = c.withBrowserSession(randomUUID());
        this.scoped = c;
        await c.startBrowser({ profileId: p.id, idleTimeoutSec: 600 }, signal);
        opened = true;
      } else {
        this.local = this.makeLocal(g, this.dir, this.cancel);
        await this.local.start(signal);
      }
      const mode = this.remote ? "remote-browser" : "client-proxy";
      for await (const e of c.login(p.id, { mode }, signal)) {
        check(e.profileId === p.id, "PROFILE_CHANGED");
        if (e.type === "waiting") {
          loginStarted = true;
          if (this.remote)
            void this.watch(c, AbortSignal.any([signal, stopStream.signal])).catch(() => {
              if (!signal.aborted && !stopStream.signal.aborted)
                this.report("waiting", "画面中断，仍在等待 CLI 确认。");
            });
        } else if (e.type === "browser_opened")
          this.report("ready", "在下方完成网页操作，正在等待 CLI 确认。");
        else if (e.type === "auth_url" && this.local) {
          await this.local.navigate(e, p.id, signal);
          if (e.callback.kind === "code")
            this.report("code", "在隔离浏览器中授权，再粘贴授权码或完整回调地址。");
          else this.report("ready", "请在本机隔离浏览器中完成授权，回调将自动提交。");
        } else if (e.type === "succeeded" || e.type === "failed" || e.type === "aborted") {
          opened = false;
          stopStream.abort();
          this.scoped = undefined;
          this.report("checking", "正在核验槽位登录状态…");
          delete m.view.auth[this.key];
          if (m.link === g) await m.verify(this.key).catch(() => {});
          final = outcome(e, m.view.auth[this.key]?.status);
          break;
        }
      }
    } catch (e) {
      const code = errorCode(e);
      const message: Record<string, string> = {
        REMOTE_UNAVAILABLE: "此节点不支持 VPS 浏览器登录，请升级 VAG 服务端。",
        API_CONFIGURED: "该槽位已配置 API，无需网页登录。",
        PROFILE_BUSY: "槽位正忙，请等待正在进行的操作结束。",
        BROWSER_BUSY: "远端授权盒已被占用，不会接管其他会话。",
        EGRESS: "隔离浏览器与 VPS 出口不一致或不可验证，已停止授权。",
        CHROME: "无法启动本机 Chrome 或 Edge。",
        CALLBACK: "回调端口被占用或地址无效。",
        INCOMPLETE_STREAM: "登录流中断，请回到槽位重新核验。",
      };
      const unsupported = this.remote && e instanceof Error && "status" in e && [404, 405, 501].includes(Number(e.status));
      final = ["failure", unsupported ? message.REMOTE_UNAVAILABLE : message[code] ?? "无法确认登录，请重新核验槽位。"];
      if (loginStarted) delete m.view.auth[this.key];
    } finally {
      stopStream.abort();
      if (opened && this.scoped && m.view.info?.capabilities?.includes("browser-session")) {
        await this.scoped.stopBrowser(AbortSignal.timeout(8000), this.profile).catch(() => {});
      }
      this.scoped = undefined;
      await this.local?.close();
      this.local = undefined;
      this.finished = true;
      if (!life.aborted) this.report(...final);
      if (m.view.state === "online") void m.refresh().catch(() => {});
    }
  }
  async act(action: string, a: Record<string, unknown>, copy: (text: string) => void | Promise<void>) {
    if (action === "ack") {
      this.frames.ack(Number(a.seq));
      return;
    }
    check(!this.finished, "LOGIN_CLOSED");
    if (action === "code") {
      check(this.local && typeof a.value === "string" && a.value.length <= 8192);
      await this.local.code(a.value);
      this.report("checking", "回调已提交，等待 CLI 确认…");
      return;
    }
    const client = this.scoped;
    check(client, "LOGIN_CLOSED");
    const signal = AbortSignal.any([this.cancel.signal, AbortSignal.timeout(8000)]);
    const profileId = this.profile;
    if (action === "clipboard") {
      const { text } = await client.browserClipboard(profileId, signal);
      check(typeof text === "string" && [...text].length <= 512);
      await copy(text);
    } else if (action === "tab") {
      check(typeof a.tabId === "string" && /^[\w-]{1,128}$/.test(a.tabId));
      await client.selectBrowserTab({ profileId, tabId: a.tabId }, signal);
    } else if (action === "input") {
      await client.browserInput({ ...a, profileId } as BrowserInputRequest, signal);
    }
  }
  async close() {
    this.cancel.abort();
    await this.task;
  }
}
