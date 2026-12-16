import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { dialog, screen, type BrowserWindow } from "electron";
import source from "./desktop-account.py";
import { options, ssh, sshError } from "./tunnel";
import { check, Fault } from "./store";
import type { NodeConfig, View } from "../shared";
import { parseReply, type Action } from "./account";
async function account(node: NodeConfig, action: Action, signal: AbortSignal) {
  const { args, env } = options(node, "desktop");
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      ssh,
      [...args, "-o", "ClearAllForwardings=yes", node.sshAlias, "sudo -n /usr/bin/python3 -I - " + action],
      { signal, env, windowsHide: true, timeout: 45000, maxBuffer: 2048 },
      (err, out, stderr) => {
        if (err)
          return reject(err.code === 255 ? sshError(stderr, node, "desktop") : new Fault("RDP_ACCOUNT"));
        try {
          resolve(parseReply(action, out.trim()));
        } catch (e) {
          reject(e);
        }
      },
    );
    child.stdin?.on("error", () => {}).end(source);
  });
}

type Pipe = ChildProcessByStdio<Writable, Readable, null>;
export class Embedded {
  private pipe?: Pipe;
  private full = false;
  constructor(
    private win: BrowserWindow,
    private view: View,
    private notify: () => void,
  ) {}
  async open(port: number, signal: AbortSignal, dispose: () => Promise<void>) {
    check(process.platform === "win32", "RDP_LAUNCH");
    const node = this.view.config;
    let secret = await account(node, "read", signal);
    if (secret === "MISSING") {
      const answer = await dialog.showMessageBox(this.win, {
        type: "question",
        title: "启用桌面自动登录",
        message: "在 " + node.name + " 创建 vag-desktop？",
        detail:
          "通过 SSH 和免密 sudo 创建一个普通用户，使用独立主目录。保留原账户和槽位，桌面无法直接使用原账户的文件。以后连接时自动登录。",
        buttons: ["取消", "创建并连接"],
        defaultId: 0,
        cancelId: 0,
      });
      check(answer.response === 1, "DECLINED");
      signal.throwIfAborted();
      secret = await account(node, "create", signal);
    }
    signal.throwIfAborted();
    const hwnd = this.win.getNativeWindowHandle().readBigUInt64LE();
    const pipe = (this.pipe = spawn(join(__dirname, "VagRdpHost.exe"), [], {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: false,
    }));
    const state: NonNullable<View["rdp"]> = (this.view.rdp = {
      port,
      stage: "starting",
      embedded: true,
      mode: "dynamic",
    });
    const update = () => {
      if (!signal.aborted) this.notify();
    };
    signal.addEventListener(
      "abort",
      () => {
        if (this.pipe === pipe) {
          if (this.full && !this.win.isDestroyed()) this.win.setFullScreen(false);
          this.full = false;
          this.pipe = undefined;
        }
        pipe.stdin.end("stop\n");
        const timer = setTimeout(() => {
          if (pipe.exitCode === null) pipe.kill();
        }, 1500);
        timer.unref();
        pipe.once("exit", () => clearTimeout(timer));
      },
      { once: true },
    );
    let verified = false;
    const verify = async () => {
      for (let i = 0; i < 6 && !signal.aborted; i++) {
        await wait(1800 + i * 600, undefined, { signal });
        if ((await account(node, "verify", signal)) === "SESSION" && !signal.aborted) {
          state.stage = "session";
          update();
          return;
        }
      }
    };
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => fail("RDP_LAUNCH"), 18000);
      let started = false;
      function fail(code: string) {
        clearTimeout(timer);
        reject(new Fault(code));
        if (!signal.aborted) {
          if (started) report(code);
          void dispose();
        }
      }
      const report = (code: string) => {
        this.view.desktopError = code;
        update();
      };
      pipe.once("error", () => fail("RDP_LAUNCH"));
      pipe.once("exit", () => fail("RDP_CLOSED"));
      pipe.stdin.on("error", () => fail("RDP_LAUNCH"));
      createInterface({ input: pipe.stdout }).on("line", (line) => {
        if (signal.aborted) return;
        switch (line) {
          case "ready":
            started = true;
            clearTimeout(timer);
            resolve();
            break;
          case "connected":
            state.stage = "connected";
            if (!verified) {
              verified = true;
              void verify().catch(() => {});
            }
            break;
          case "detached":
            state.detached = true;
            break;
          case "docked":
            state.detached = false;
            break;
          case "failed":
            fail("RDP_LAUNCH");
            return;
          case "disconnected":
            fail("RDP_CLOSED");
            return;
          default:
            return;
        }
        update();
      });
      pipe.stdin.write([hwnd, process.pid, port, secret].join(" ") + "\n");
      secret = "";
    });
  }
  display(action: string) {
    if (action === "restore" || action === "full") {
      this.full = action === "full" && !!this.pipe;
      this.win.setFullScreen(this.full);
      return;
    }
    if (action === "hide" && this.full) this.display("restore");
    if (!this.pipe) return;
    const state = this.view.rdp;
    if (state && (action === "dynamic" || action === "actual" || action === "fit")) {
      state.mode = action;
      this.notify();
    }
    this.pipe.stdin.write(action + "\n");
  }
  bounds(a: Record<string, unknown>) {
    if (!this.pipe) return;
    const [width, height] = this.win.getContentSize();
    const x = Number(a.x),
      y = Number(a.y),
      w = Number(a.width),
      h = Number(a.height);
    if (x + w > width + 2 || y + h > height + 2 || w < 50 || h < 50) {
      this.pipe.stdin.write("hide\n");
      return;
    }
    // Convert renderer DIPs to physical client pixels on the host's monitor.
    const scale = screen.getDisplayMatching(this.win.getBounds()).scaleFactor;
    this.pipe.stdin.write("bounds " + [x, y, w, h].map((v) => Math.round(v * scale)).join(" ") + "\n");
  }
}
