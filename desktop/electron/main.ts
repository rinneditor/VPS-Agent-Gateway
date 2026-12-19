import {
  app,
  safeStorage,
  shell,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  Tray,
  session,
} from "electron";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { mkdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import type { CliId } from "vps-agent-gateway/protocol";
import { config, check, Fault, privateRoot, Store, sweep } from "./store";
import { Monitor, errorCode } from "./monitor";
import { mark } from "./mark.js";
import { Embedded } from "./embedded";
import { Desktop } from "./rdp";
import { Login } from "./login";
import { validate } from "./ipc";
import { apiOps } from "../profiles";
import { bindVpb, importVpb } from "./vpb";
import { lookup } from "./vpb-release";
import { setupOptions, manageVpb } from "./vpb-bootstrap";
import { probeRoute } from "./route";
import { inspectDeployment, deployNode, manageAgents, manageGateway, manageRemoteDesktop } from "./initialize";
import { componentStates, desktopIssue, failedDeployment, satisfied } from "../deployment";
import type { Deployment } from "../shared";
import { generateKey } from "./keypair";
import { verifyHost } from "./host-trust";
import { resolveConnection, sendToCoWork, timedCopy } from "./connection";
import { remote, setTrustRoot } from "./tunnel";
import { sshBinding, isVpb, viaProxy, type VpbPhase, type Notice, type DesktopUpdate, type NodeConfig } from "../shared";

// Keep Chromium compositing below the native RDP child HWND on Windows.
if (process.platform === "win32") app.disableHardwareAcceleration();

type NodeEntry = { monitor: Monitor; desktop: Desktop; embedded: Embedded };
const nodes = new Map<string, NodeEntry>();
const logins = new Map<BrowserWindow, Login>();
const generatedKeys = new Map<string, { path: string; publicKey: string }>();
const chosenKeys = new Set<string>();
const versionChecks = new Set<AbortController>();
const initializing = new Set<string>();
const imports = new Set<AbortController>();
const cleanup = new Set<Promise<void>>();
let store: Store, main: BrowserWindow, tray: Tray;
const tokenClipboard = timedCopy(clipboard);
let exiting = false,
  done = false;
const ui = join(__dirname, "ui/index.html");
const entry = pathToFileURL(ui).href;
function send(win: BrowserWindow, event: Notice) {
  if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send("vag:event", event);
}
let trayModes = "";
function notify() {
  if (exiting || !main) return;
  send(main, { type: "nodes", nodes: [...nodes.values()].map((x) => x.monitor.view) });
  const modes = [...nodes.values()].map(x => x.monitor.view.desktopAvailable ? "1" : "0").join("");
  if (tray && modes !== trayModes) {
    trayModes = modes;
    menu();
  }
  tray?.setToolTip(
    "VAG Desktop · " +
      [...nodes.values()].filter((x) => x.monitor.view.state === "online").length +
      " 个在线节点",
  );
}
function show() {
  if (main.isMinimized()) main.restore();
  main.show();
  main.focus();
  notify();
}
function windowFor(login: boolean) {
  const win = new BrowserWindow({
    title: login ? "VAG · 登录" : "VAG Desktop",
    width: login ? 870 : 1140,
    height: login ? 885 : 760,
    minWidth: login ? 550 : 916,
    minHeight: login ? 540 : 610,
    backgroundColor: "#f7f7fa",
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      nodeIntegration: false,
      sandbox: true,
      contextIsolation: true,
      webviewTag: false,
      devTools: false,
      spellcheck: false,
      partition: "vag-ui",
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.webContents.on("will-attach-webview", (e) => e.preventDefault());
  win.webContents.on("render-process-gone", () => {
    if (login) win.destroy();
    else void quit();
  });
  win.once("ready-to-show", () => win.show());
  return win;
}
function add(node: NodeConfig) {
  const monitor = new Monitor(node, notify, () => main.isVisible() && !main.isMinimized());
  const record = store.records.get(node.id);
  monitor.view.deployment = record?.deployment;
  monitor.view.desktopAvailable = desktopIssue(record?.deployment) ? false :
    record?.desktopInstalled ?? (record?.fingerprint ? true : undefined);
  monitor.onDesktop = (installed) => {
    if (nodes.get(node.id)?.monitor !== monitor) return;
    try {
      store.rememberDesktop(node.id, installed);
    } catch {
      // A cache write failure must not interrupt an authenticated gateway connection.
    }
  };
  if (isVpb(node))
    bindVpb(
      node,
      () => {
        const value = store.records.get(node.id)?.sealedVpb;
        check(value && process.platform === "win32" && safeStorage.isEncryptionAvailable(), "VPB_CONFIG");
        return safeStorage.decryptString(Buffer.from(value, "base64"));
      },
      (protocol) => {
        monitor.view.vpbActive = protocol;
        const check = monitor.view.desktopCheck;
        if (protocol && check?.status === "checking") check.protocol = protocol;
        notify();
      },
    );
  const desktop = new Desktop(store, monitor.view, notify, async (n, value, prior) => {
    show();
    const answer = await dialog.showMessageBox(main, {
      type: prior ? "warning" : "question",
      title: "核对 RDP 证书",
      buttons: ["取消", "信任并连接"],
      defaultId: 0,
      cancelId: 0,
      message: n.name + " · " + n.sshAlias + (prior ? " 的证书已变更" : " 首次连接远程桌面"),
      detail:
        "已核对转发端口与网关的 SHA-256 指纹。请在 VPS 上独立确认。\n\n" +
        (prior ? "原指纹\n" + prior + "\n\n" : "") +
        "当前指纹\n" +
        value +
        "\n\nnode ~/.vag/bin/vag.mjs desktop status --json",
    });
    return answer.response === 1;
  });
  nodes.set(node.id, { monitor, desktop, embedded: new Embedded(main, monitor.view, notify) });
}
function menu() {
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "打开 VAG Desktop", click: show },
      { type: "separator" },
      ...[...nodes.values()].map(({ monitor: m }) => ({
        label: (m.view.desktopAvailable ? "远程桌面 · " : "管理节点 · ") + m.view.config.name.replaceAll("&", "&&"),
        click: () => {
          show();
          send(main, { type: "openDesktop", id: m.view.config.id });
          if (m.view.desktopAvailable && !m.view.rdp)
            void command("rdp", { id: m.view.config.id }).catch((e) => {
              if (errorCode(e) !== "DECLINED") {
                m.view.desktopError = errorCode(e);
                notify();
              }
            });
        },
      })),
      { type: "separator" },
      { label: "退出并断开连接", click: () => void quit() },
    ]),
  );
}
async function stop(n: NodeEntry) {
  await Promise.all(
    [...logins]
      .filter(([, l]) => l.monitor === n.monitor)
      .map(async ([w, l]) => {
        if (!w.isDestroyed()) w.destroy();
        await l.close();
      }),
  );
  await Promise.allSettled([n.desktop.stop(), n.monitor.stop()]);
}
async function quit() {
  if (exiting) return;
  exiting = true;
  await tokenClipboard.clear();
  updateJob?.abort();
  for (const request of [...imports, ...versionChecks]) request.abort();
  await Promise.allSettled([...nodes.values()].map(stop));
  await Promise.allSettled([...cleanup]);
  tray?.destroy();
  done = true;
  app.quit();
}
import { desktopRelease, latestUrl, stageInstaller } from "./updater";
import { net } from "electron";
import { mkdtemp } from "node:fs/promises";
import { spawn as startInstaller } from "node:child_process";
import { once as waitForEvent } from "node:events";

let updateJob: AbortController | undefined;
let startDownload: (() => void) | undefined;
async function checkDesktopUpdate() {
  if (updateJob) return;
  const job = (updateJob = new AbortController());
  const current = app.getVersion();
  let phase: DesktopUpdate["stage"] = "checking";
  const verifying = () => phase === "verifying";
  let version = "", size = 0;
  const report = (stage: DesktopUpdate["stage"], bytes = 0, message = "") => {
    if (!exiting) send(main, { type: "desktopUpdate", stage, current, version, size, bytes, message });
  };
  try {
    report(phase);
    const response = await net.fetch(latestUrl, {
      credentials: "omit", cache: "no-store",
      signal: AbortSignal.any([job.signal, AbortSignal.timeout(15000)]),
    });
    if (!response.ok) throw Error("Release unavailable");
    const asset = desktopRelease(current, await response.json());
    job.signal.throwIfAborted();
    if (!asset) return report("current");
    version = asset.version;
    size = asset.size;
    phase = "available";
    await new Promise<void>(resolve => {
      startDownload = resolve;
      job.signal.addEventListener("abort", () => resolve(), { once: true });
      report("available");
    });
    startDownload = undefined;
    job.signal.throwIfAborted();
    if (exiting) return;
    if (imports.size) return report("failed", 0, "请等待节点操作完成后重试。");
    if (!app.isPackaged) return report("failed", 0, "开发环境不支持自动安装。");
    phase = "downloading";
    report(phase);
    const dir = await mkdtemp(join(app.getPath("temp"), "vag-update-"));
    const download = await net.fetch(asset.url, {
      credentials: "omit", signal: AbortSignal.any([job.signal, AbortSignal.timeout(600000)]),
    });
    let last = 0;
    const exe = await stageInstaller(dir, download, asset, ratio => {
      job.signal.throwIfAborted();
      const now = Date.now();
      if (ratio < 1 && now - last < 80) return;
      last = now;
      main.setProgressBar(ratio);
      report("downloading", Math.round(size * ratio));
    }, () => {
      job.signal.throwIfAborted();
      phase = "verifying";
      report("verifying", size);
    });
    job.signal.throwIfAborted();
    if (exiting || imports.size) throw Error("Busy");
    phase = "installing";
    report(phase, size);
    // Paint the restart notice before the installer takes over the window.
    await new Promise(resolve => setTimeout(resolve, 850));
    if (exiting || imports.size) throw Error("Busy");
    const child = startInstaller(exe, ["/S", "--updated", "--force-run"], {
      detached: true, stdio: "ignore", windowsHide: true,
    });
    await waitForEvent(child, "spawn");
    child.unref();
    await quit();
  } catch {
    if (job.signal.aborted) report("cancelled");
    else report("failed", 0, phase === "checking" ? "无法获取正式版信息，请检查 GitHub 连接。"
      : phase === "downloading" ? "下载中断，请检查网络和磁盘空间。"
      : verifying() ? "安装包校验未通过或文件不可用，已停止安装。"
      : "无法启动安装，请结束节点操作后重试。");
  } finally {
    startDownload = undefined;
    updateJob = undefined;
    if (!main.isDestroyed()) main.setProgressBar(-1);
  }
}

async function command(op: string, a: Record<string, unknown>) {
  if (op === "downloadDesktopUpdate") return startDownload?.();
  if (op === "cancelDesktopUpdate") return updateJob?.abort();
  if (op === "checkDesktopUpdate") return checkDesktopUpdate();
  if (op === "init") {
    notify();
    return;
  }
  if (op === "quit") {
    void quit();
    return;
  }
  if (op === "save") {
    check(!imports.size, "VPB_BUSY");
    const node = config({ ...a, id: a.id || randomUUID() });
    const old = nodes.get(node.id);
    check(!a.id || old, "NODE_CHANGED");
    check(!old || (old.monitor.view.state === "offline" && !old.monitor.view.rdp), "DISCONNECT_FIRST");
    const prior = old?.monitor.view.config;
    const changed = !prior || sshBinding(prior) !== sshBinding(node);
    if (node.identityFile && node.identityFile !== prior?.identityFile)
      check(chosenKeys.has(node.identityFile), "SSH_IDENTITY");
    if (node.sshUser && changed) {
      const request = new AbortController();
      imports.add(request);
      try {
        await verifyHost(node, request.signal, async (fingerprint) => {
          const result = await dialog.showMessageBox(main, {
            type: "question",
            title: "核对 SSH 主机指纹",
            message: node.sshAlias + ":" + node.sshPort,
            detail:
              fingerprint +
              "\n\n请与 VPS 控制台显示的 SSH 主机指纹核对。一致后再信任，VAG 将在本机记住该指纹。",
            buttons: ["取消", "信任并连接"],
            defaultId: 0,
            cancelId: 0,
          });
          return result.response === 1;
        });
        check(
          !exiting &&
            nodes.get(node.id) === old &&
            (!old || (old.monitor.view.state === "offline" && !old.monitor.view.rdp)),
          "NODE_CHANGED",
        );
      } finally {
        imports.delete(request);
      }
    }
    let imported: string | undefined;
    if (isVpb(node) && (a.refreshVpb || changed || !store.records.get(node.id)?.sealedVpb)) {
      check(process.platform === "win32" && safeStorage.isEncryptionAvailable(), "VPB_STORAGE");
      const request = new AbortController();
      imports.add(request);
      try {
        const setup = setupOptions(a);
        const progress = (phase: VpbPhase) => send(main, { type: "vpbProgress", phase });
        const profile = await importVpb(node, request.signal, setup, progress);
        if (setup) {
          progress("verifying");
          const probe = { ...node };
          bindVpb(
            probe,
            () => profile,
            () => {},
          );
          try {
            await probeRoute(probe, request.signal);
          } catch (error) {
            if (error instanceof Fault && ["VPB_DOWN", "ROUTE_TIMEOUT"].includes(error.message))
              throw new Fault("VPB_UNREACHABLE");
            throw error;
          }
        }
        check(
          !exiting &&
            nodes.get(node.id) === old &&
            (!old || (old.monitor.view.state === "offline" && !old.monitor.view.rdp)),
          "NODE_CHANGED",
        );
        imported = safeStorage.encryptString(profile).toString("base64");
      } finally {
        imports.delete(request);
      }
    }
    store.save(node, undefined, imported);
    old?.monitor.cancelDiscovery();
    old?.monitor.cancelRoute();
    add(node);
    menu();
    notify();
    return node.id;
  }
  const n = nodes.get(String(a.id));
  check(n, "NODE_CHANGED");
  check(
    !initializing.has(n.monitor.view.config.id) || ["viewport", "display", "diagnose"].includes(op),
    "DEPLOY_BUSY",
  );
  const { monitor: m, desktop, embedded } = n;
  const key = String(a.key);
  switch (op) {
    case "remove":
      check(m.view.state === "offline" && !m.view.rdp, "DISCONNECT_FIRST");
      store.remove(m.view.config.id);
      m.cancelDiscovery();
      m.cancelRoute();
      nodes.delete(m.view.config.id);
      menu();
      break;
    case "discoverDesktop":
      await m.discoverDesktop();
      return;
    case "connect":
      await m.connect();
      break;
    case "disconnect":
      await stop(n);
      break;
    case "checkRoute":
      await m.checkRoute();
      break;
    case "refresh":
      await m.refresh();
      break;
    case "viewport":
      embedded.bounds(a);
      return;
    case "display":
      embedded.display(String(a.action));
      return;
    case "rdp":
    case "external":
    case "forward": {
      const issue = desktopIssue(m.view.deployment);
      if (issue) throw new Fault(issue);
      await desktop.start(
        await m.connect(),
        op === "forward",
        op === "rdp" && process.platform === "win32" ? embedded.open.bind(embedded) : undefined,
      );
      break;
    }
    case "endRdp":
      await desktop.stop();
      break;
    case "copy":
      check(m.view.rdp?.port);
      await clipboard.writeText("127.0.0.1:" + m.view.rdp.port);
      break;
    case "setup":
      await clipboard.writeText("node ~/.vag/bin/vag.mjs desktop setup");
      break;
    case "diagnose":
      await clipboard.writeText(
        JSON.stringify({
          app: app.getVersion(),
          protocol: m.view.info?.protocolVersion,
          transport: viaProxy(m.view.config, "gateway") ? (isVpb(m.view.config) ? "vpb" : "proxy") : "direct",
          desktopTransport: viaProxy(m.view.config, "desktop")
            ? isVpb(m.view.config)
              ? "vpb"
              : "proxy"
            : "direct",
          vpbProtocol: m.view.config.vpbProtocol,
          activeProtocol: m.view.vpbActive,
          gatewayMs: m.view.gatewayMs,
          desktopCheck: m.view.desktopCheck,
          desktopCode: m.view.desktopError,
          step: m.step,
          code: m.view.error,
          ms: m.elapsed,
          last: m.view.last,
        }),
      );
      break;
    case "auth":
      await m.verify(key);
      break;
    case "create":
      await m.change(op, String(a.profile), a.cli as CliId);
      break;
    case "logout":
    case "clear":
    case "delete":
      await m.change(op, key);
      break;
    case "cancel":
      await m.cancel(String(a.runId), Number(a.startedAt));
      break;
    case "login":
    case "remote":
    case "proxy": {
      check(m.view.state === "online", "DISCONNECTED");
      m.account(key);
      const old = [...logins].find(([, l]) => l.monitor === m && l.key === key);
      if (old) {
        old[0].focus();
        return;
      }
      const w = windowFor(true);
      const login = new Login(m, key, op === "login" ? undefined : op === "remote", store.dir, (event) => send(w, event));
      logins.set(w, login);
      w.on("closed", () => {
        logins.delete(w);
        const closing = login.close();
        cleanup.add(closing);
        void closing.finally(() => cleanup.delete(closing));
      });
      await w.loadFile(ui, { hash: "login" });
      break;
    }
  }
  notify();
}

function icon() {
  const pixels = Buffer.alloc(32 * 32 * 4);
  for (let y = 0; y < 32; y++)
    for (let x = 0; x < 32; x++) {
      const [r, g, b, a] = mark(x + 0.5, y + 0.5);
      pixels.set([b, g, r, a], (y * 32 + x) * 4);
    }
  return nativeImage.createFromBitmap(pixels, { width: 32, height: 32 });
}
async function boot() {
  session.fromPartition("vag-ui").setPermissionRequestHandler((_w, _p, cb) => cb(false));
  session.fromPartition("vag-ui").setPermissionCheckHandler(() => false);
  const dir = join(app.getPath("userData"), "private");
  privateRoot(dir);
  setTrustRoot(dir);
  sweep(dir);
  store = new Store(dir);
  Menu.setApplicationMenu(null);
  main = windowFor(false);
  main.on("close", (e) => {
    if (!exiting) {
      e.preventDefault();
      main.hide();
    }
  });
  const rearm = () => {
    for (const n of nodes.values()) n.monitor.arm();
  };
  main.on("hide", rearm).on("show", rearm).on("minimize", rearm).on("restore", rearm);
  if (process.platform === "win32") main.setIcon(icon());
  tray = new Tray(icon());
  tray.on("click", show);
  for (const record of store.records.values()) add(record.config);
  menu();
  ipcMain.handle("vag:command", async (e, op, raw) => {
    try {
      const w = BrowserWindow.fromWebContents(e.sender);
      check(!exiting && w && e.senderFrame === e.sender.mainFrame, "DENIED");
      const login = logins.get(w);
      check((login || w === main) && e.senderFrame.url === entry + (login ? "#login" : ""), "DENIED");
      const a = validate(!!login, op, raw);
      if (login) {
        if (op === "init") void login.init();
        else if (op === "begin") void login.start(a.mode as "remote-browser" | "client-proxy");
        else if (op === "close")
          setImmediate(() => {
            if (!w.isDestroyed()) w.close();
          });
        else await login.act(op, a, (t) => clipboard.writeText(t));
        return { ok: true };
      }
      if (["connectionInfo", "copyConnection", "copyToken", "importCoWork"].includes(op)) {
        const id = String(a.id);
        const node = nodes.get(id)?.monitor.view.config;
        check(node && !initializing.has(id), "NODE_CHANGED");
        const current = () => check(!exiting && nodes.get(id)?.monitor.view.config === node, "NODE_CHANGED");
        if (op === "connectionInfo" || op === "copyConnection") {
          const connection = await resolveConnection(node);
          current();
          if (op === "connectionInfo") return { ok: true, connection };
          const value = connection[a.field as "host" | "port" | "username" | "identityFile"];
          check(value, "SSH_IDENTITY");
          await clipboard.writeText(String(value));
          return { ok: true };
        }
        const job = new AbortController();
        imports.add(job);
        try {
          const connection = op === "importCoWork" ? await resolveConnection(node) : undefined;
          const token = await remote(node, "token", job.signal);
          current();
          if (connection) await sendToCoWork(node, connection, token);
          else await tokenClipboard.copy(token);
          return { ok: true };
        } finally { imports.delete(job); }
      }
      const apiOp = apiOps.find(action => action === op);
      if (apiOp) {
        const monitor = nodes.get(String(a.id))?.monitor;
        check(monitor && !initializing.has(String(a.id)), "DISCONNECTED");
        return { ok: true, models: await monitor.api(apiOp, a) };
      }
      if (op === "generateKey") {
        const name = String(a.name);
        const job = generateKey(name);
        const pending = job.then(
          () => {},
          () => {},
        );
        cleanup.add(pending);
        try {
          const { path, publicKey, fingerprint } = await job;
          chosenKeys.add(path);
          generatedKeys.set(name, { path, publicKey });
          return { ok: true, generated: { path, fingerprint } };
        } finally {
          cleanup.delete(pending);
        }
      }
      if (op === "copyPublicKey" || op === "showPublicKey") {
        const key = generatedKeys.get(String(a.name));
        check(key, "KEY_GENERATE");
        if (op === "copyPublicKey") clipboard.writeText(key.publicKey);
        else shell.showItemInFolder(key.path + ".pub");
        return { ok: true };
      }
      if (op === "checkAgents" || op === "installAgent" || op === "checkRemoteDesktop" || op === "upgradeRemoteDesktop" || op === "inspectNode" || op === "deployNode" || op === "checkGateway" || op === "upgradeGateway" || op === "checkVpb" || op === "upgradeVpb") {
        const id = String(a.id);
        const entry = nodes.get(id);
        check(entry, "NODE_CHANGED");
        const { config: node, rdp, state } = entry.monitor.view;
        check(!initializing.has(id) && !imports.size, "DEPLOY_BUSY");
        check(!rdp && state !== "connecting" && state !== "retry", "DISCONNECT_FIRST");
        const job = new AbortController();
        const reading = ["checkRemoteDesktop", "checkGateway", "checkVpb"].includes(op);
        const jobs = reading ? versionChecks : imports;
        jobs.add(job);
        if (!reading) initializing.add(id);
        try {
          entry.monitor.cancelDiscovery();
          if (op === "checkAgents" || op === "installAgent") {
            check(op === "checkAgents" || state === "offline", "DISCONNECT_FIRST");
            const agents = await manageAgents(node, job.signal, op === "installAgent" ? a.cli as CliId : undefined,
              async row => {
                const action = row.current ? "更新" : "安装";
                const name = { codex: "Codex CLI", "claude-code": "Claude Code", antigravity: "Antigravity CLI" }[row.cli];
                const choice = await dialog.showMessageBox(main, {
                  type: "question", title: action + name, message: node.name + " · " + name,
                  detail: (row.current ? row.current + " → " : "") + row.latest +
                    "\n将由该节点的 SSH 用户从官方来源下载并" + action + "，不使用 sudo。不会自动登录账号。",
                  buttons: ["取消", "确认" + action], cancelId: 0, defaultId: 0,
                });
                return choice.response === 1;
              });
            return { ok: true, agents };
          }
          if (op === "checkRemoteDesktop" || op === "upgradeRemoteDesktop") {
            check(op === "checkRemoteDesktop" || state === "offline", "DISCONNECT_FIRST");
            try {
              const update = await manageRemoteDesktop(node, job.signal, op === "upgradeRemoteDesktop"
                ? async (changes) => {
                    const answer = await dialog.showMessageBox(main, {
                      type: "warning", title: "更新远程桌面", message: node.name + " · " + node.sshAlias,
                      detail: "仅升级以下已安装的桌面组件。桌面服务可能重启，请先保存工作并退出桌面会话。\n\n" + changes.join("\n"),
                      buttons: ["取消", "更新远程桌面"], cancelId: 0, defaultId: 0,
                    });
                    return answer.response === 1;
                  } : undefined);
              entry.monitor.setDesktop(true);
              notify();
              return { ok: true, update };
            } catch (error) {
              if (errorCode(error) === "DESKTOP_MISSING") {
                entry.monitor.setDesktop(false);
                notify();
              }
              throw error;
            }
          }
          if (op === "checkGateway" || op === "upgradeGateway") {
            check(op === "checkGateway" || state === "offline", "DISCONNECT_FIRST");
            const update = await manageGateway(node, job.signal, op === "upgradeGateway"
              ? async (from, to) => {
                  const result = await dialog.showMessageBox(main, {
                    type: "question", title: "更新 VAG 服务端",
                    message: node.name + " · " + node.sshAlias + "  " + from + " → " + to,
                    detail: "将备份并替换网关程序，重启用户服务。保留账号、配置、远程桌面和 VPB。验证失败时尝试恢复上一版。",
                    buttons: ["取消", "确认更新"], defaultId: 0, cancelId: 0,
                  });
                  return result.response === 1;
                } : undefined);
            return { ok: true, update };
          }
          if (op === "checkVpb" || op === "upgradeVpb") {
            check(op === "checkVpb" || state === "offline", "DISCONNECT_FIRST");
            const update = await manageVpb(
              node,
              job.signal,
              op === "upgradeVpb"
                ? async (from, to) => {
                    const choice = await dialog.showMessageBox(main, {
                      type: "warning",
                      title: "升级 VPB",
                      message: node.name + " · " + node.sshAlias + "  " + from + " → " + to,
                      detail:
                        "将通过原始 SSH 连接更新 VPB 管理器和服务端 sing-box，重启服务时会短暂断开代理连接。保留现有端口、证书和口令。",
                      buttons: ["取消", "确认升级"],
                      defaultId: 0,
                      cancelId: 0,
                    });
                    return choice.response === 1;
                  }
                : undefined,
              undefined,
              (signal, force) => lookup(signal, force || a.refresh === true),
            );
            return { ok: true, update };
          }
          const saveProgress = (d?: Deployment) => {
            entry.monitor.view.deployment = store.rememberDeployment(id, d);
            notify();
          };
          if (op === "inspectNode") {
            const inventory = await inspectDeployment(node, job.signal);
            const pending = entry.monitor.view.deployment;
            entry.monitor.setDesktop(inventory.desktop === "ready");
            if (pending) saveProgress(satisfied(inventory, pending.plan) ? undefined :
              { ...pending, components: componentStates(inventory) });
            notify();
            return { ok: true, inventory, deployment: entry.monitor.view.deployment };
          }
          const plan = {
            gateway: a.gateway === true,
            desktop: a.desktop === true,
            account: a.account === true,
            vpb: a.vpb === true,
          };
          const items = [
            plan.gateway && "VAG 网关、系统依赖和按需创建的 2 GiB Swap",
            plan.desktop && "XFCE 和 xrdp",
            plan.account && "独立普通用户 vag-desktop",
            plan.vpb && "VPB 服务（TCP/UDP 443）",
          ].filter(Boolean);
          const decision = await dialog.showMessageBox(main, {
            type: "question",
            title: "确认节点部署",
            message: node.name + " · " + node.sshAlias,
            detail:
              "将通过 SSH 和免密 sudo 安装以下内容。\n\n" +
              items.join("\n") +
              "\n\n保留已有服务和当前线路。安装期间请勿退出应用。",
            buttons: ["取消", "开始部署"],
            defaultId: 0,
            cancelId: 0,
          });
          check(decision.response === 1 && !exiting, "DECLINED");
          let pending: Deployment = { phase: "inspect", plan };
          try {
            const inventory = await deployNode(node, job.signal, plan, (phase, state) => {
              pending = { ...pending, phase, components: state && componentStates(state),
                apt: pending.apt || phase === "apt" };
              saveProgress(pending);
              send(main, { type: "deployProgress", id, phase, components: pending.components });
            });
            entry.monitor.setDesktop(inventory.desktop === "ready");
            saveProgress();
            if (entry.monitor.view.state === "online") await entry.monitor.refresh().catch(() => {});
            return { ok: true, inventory };
          } catch (err) {
            const failed = failedDeployment(pending, errorCode(err));
            if (desktopIssue(failed)) entry.monitor.setDesktop(false);
            else if (failed.components?.desktop === "ready") entry.monitor.setDesktop(true);
            saveProgress(failed);
            throw err;
          }
        } finally {
          jobs.delete(job);
          if (!reading) initializing.delete(id);
        }
      }
      if (op === "pickIdentity") {
        const result = await dialog.showOpenDialog(main, {
          title: "选择 SSH 私钥",
          defaultPath: join(homedir(), ".ssh"),
          properties: ["openFile"],
        });
        if (result.canceled || !result.filePaths[0]) return { ok: false, error: "DECLINED" };
        const path = result.filePaths[0];
        chosenKeys.add(path);
        return { ok: true, path };
      }
      return { ok: true, id: await command(op, a) };
    } catch (e) {
      const code = errorCode(e);
      return { ok: false, error: code };
    }
  });
  await main.loadFile(ui);
}
// An explicit Chromium data directory is already isolated. Resolving redirected Windows
// AppData can fail in that environment, even before the first window is created.
if (process.platform === "win32" && !app.commandLine.hasSwitch("user-data-dir") &&
    dirname(app.getPath("userData")) === app.getPath("appData")) {
  const root = join(homedir(), ".vag-desktop");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  app.setPath("userData", root);
  app.setPath("sessionData", root);
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => {
    if (main) show();
  });
  app.on("before-quit", (e) => {
    if (!done) {
      e.preventDefault();
      void quit();
    }
  });
  app
    .whenReady()
    .then(boot)
    .catch((err) => {
      const reason = err instanceof Fault ? err.message : (err?.code ?? err?.status ?? err?.name);
      dialog.showErrorBox(
        "VAG Desktop",
        "启动失败，请检查用户私有目录权限、配置文件和应用资源。 (" + reason + ")",
      );
      void quit();
    });
}
