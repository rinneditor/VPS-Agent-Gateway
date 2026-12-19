// Run with the Desktop Electron binary after build/package. No SSH, browser or account is opened.
const { app, BrowserWindow, ipcMain, session } = require("electron");
const { join, resolve } = require("node:path");
const { mkdirSync, writeFileSync } = require("node:fs");
const { strict: assert } = require("node:assert");

const out = process.env.VAG_TEST_TMP;
if (!out) throw Error("Set VAG_TEST_TMP to an isolated test directory.");
const root = process.env.VAG_RELEASE_DIR
  ? join(process.env.VAG_RELEASE_DIR, "win-unpacked", "resources", "app")
  : resolve(__dirname, "../dist");
const data = join(out, "renderer-smoke");
mkdirSync(data, { recursive: true });
app.setPath("userData", data);
app.setPath("sessionData", data);
app.disableHardwareAcceleration();
app.on("window-all-closed", () => {}); // Consecutive scenarios use separate renderer processes.

const config = { id: "fixture", name: "演示节点", sshAlias: "example.test" };
const info = {
  timezone: "UTC", protocolVersion: "1.0", gatewayVersion: "1.1.3", browser: { status: "stopped" },
  capabilities: ["codex-api", "claude-api-roles-v1", "idle-delete"],
  runners: ["codex", "claude-code"].map(cli => ({ cli, available: true })),
};
const profile = { id: "personal", cli: "codex", instanceId: "one", createdAt: 1, busy: false,
  hasBrowserCache: false, activeRunIds: [] };
const api = { profile: "studio", cli: "claude-code", instanceId: "two", revision: "current",
  baseUrl: "https://example.test", model: "model-one" };
const view = { config, state: "online", info, desktopAvailable: false, cancelling: [], runs: [], auth: {},
  profiles: [profile, { ...profile, id: api.profile, cli: api.cli, instanceId: api.instanceId, api, authType: "api" }] };
const inventory = { gateway: "ready", desktop: "missing", desktopPackages: "missing", account: "missing",
  vpb: "missing", sudo: true, supported: true, ubuntu: "24.04", disk: 12000, memory: 2048, swap: true };
const deployment = { plan: { gateway: true, desktop: true, account: true, vpb: false },
  phase: "gateway", failure: "SSH_DOWN" };
let step = "boot";
const passed = [];
const calls = [];
const diagnostics = [];
let current;
let layout;
let finishDeployment;
function check(result) {
  assert.ok(result);
  passed.push(step);
}
async function render(kind, width, height) {
  current?.destroy();
  layout = kind;
  current = new BrowserWindow({ width, height, show: false, webPreferences: {
    contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false,
    partition: "vag-smoke", preload: join(root, "preload.cjs"),
  } });
  current.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  current.webContents.on("render-process-gone", (_event, details) => diagnostics.push(details.reason));
  current.webContents.on("console-message", (_event, details) => {
    if (details.level === "error") diagnostics.push("renderer error " + details.lineNumber);
  });
  await current.loadFile(join(root, "ui", "index.html"), kind.startsWith("login") ? { hash: "login" } : {});
}
const evaluate = fn => current.webContents.executeJavaScript("(" + fn.toString() + ")()");
async function capture(name) {
  if (!process.env.VAG_CAPTURE_SMOKE) return;
  // A hidden window can retain the last composited page until its first capture.
  await current.webContents.capturePage(undefined, { stayHidden: true });
  current.webContents.invalidate();
  await new Promise(resolve => setTimeout(resolve, 300));
  const [width, height] = current.getContentSize();
  const frame = await current.webContents.capturePage({ x: 0, y: 0, width, height }, { stayHidden: true });
  if (!frame.isEmpty()) writeFileSync(join(out, name + ".png"), frame.toPNG());
}
async function until(fn) {
  for (let i = 0; i < 120; i++) {
    if (await evaluate(fn)) return;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw Error("Renderer did not reach the expected state");
}
async function run() {
  const isolated = session.fromPartition("vag-smoke");
  isolated.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith("file:") }));
  ipcMain.handle("vag:command", (event, op, fields) => {
    if (event.sender !== current.webContents) return { ok: false };
    calls.push(op);
    if (op === "init") {
      event.sender.send("vag:event", layout.startsWith("login")
        ? { type: "login", phase: "choose", title: "演示节点", remote: true, remoteAvailable: layout !== "login-old" }
        : { type: "nodes", nodes: [{ ...view, deployment: ["resume", "progress"].includes(layout) ? deployment : undefined }] });
    } else if (op === "begin") calls.push(fields.mode);
    else if (op === "apiTest" || op === "apiDelete") {
      if (fields.profile === api.profile && fields.cli === api.cli && fields.instanceId === api.instanceId &&
          fields.revision === api.revision && fields.apiKey === undefined &&
          (op === "apiTest" ? fields.model === api.model && fields.baseUrl === api.baseUrl :
            fields.confirmation === api.profile)) calls.push("bound-" + op);
    }
    else if (op === "apiModels") return { ok: true, models: ["model-two"] };
    else if (op === "apiCreate") {
      if (fields.cli === "codex" && fields.profile === "demo-api" && fields.baseUrl === "" &&
          fields.model === "model-one" && typeof fields.apiKey === "string" && fields.apiKey.length > 8)
        calls.push("create-submitted");
      return { ok: false, error: "API_EXISTS" };
    } else if (op === "apiUpdate") {
      if (fields.instanceId === api.instanceId && fields.revision === api.revision && fields.cli === api.cli &&
          fields.model === "model-two" && fields.apiKey === undefined) calls.push("bound-update");
    } else if (op === "inspectNode") return layout === "gateway-only"
      ? { ok: true, inventory: { ...inventory, gateway: "missing" } }
      : { ok: true, inventory, deployment };
    else if (op === "deployNode") {
      if (layout === "gateway-only" && fields.gateway && !fields.desktop && !fields.account && !fields.vpb)
        return { ok: true, inventory };
      if (layout === "progress" && fields.desktop && fields.account && !fields.gateway && !fields.vpb) {
        event.sender.send("vag:event", { type: "deployProgress", id: config.id, phase: "desktop" });
        return new Promise(resolve => { finishDeployment = resolve; });
      }
      if (fields.desktop && fields.account && !fields.gateway && !fields.vpb) calls.push("resume-desktop");
      return { ok: false, error: "DESKTOP_APT" };
    }
    return { ok: true };
  });

  step = "grouped-actions";
  await render("profiles", 916, 610);
  await until(() => document.querySelectorAll(".slotGroup").length === 2);
  check(await evaluate(() => {
    const [accounts, interfaces] = document.querySelectorAll(".slotGroup");
    const labels = [...interfaces.querySelectorAll("button")].map(b => b.textContent.trim());
    return accounts.querySelectorAll(".row button.primary").length === 1 &&
      accounts.textContent.includes("核验") && !/授权盒登录|本机隔离登录/.test(accounts.textContent) &&
      labels.join(",") === "测试连接,获取模型,更新接口,删除" && !/登录|浏览器|授权/.test(interfaces.textContent) &&
      [...document.querySelectorAll(".slotGroup .row")].every(row => row.scrollWidth <= row.clientWidth + 1);
  }));
  current.setContentSize(1140, 760);
  await until(() => window.innerWidth >= 1080);
  await capture("profile-groups");
  step = "test-saved-interface";
  await evaluate(() => document.querySelector(".apiRow .slotActions button").click());
  await until(() => document.querySelector(".apiRow [role=status]")?.textContent.includes("连接测试通过"));
  check(calls.includes("bound-apiTest") && !calls.includes("login"));
  step = "select-model-and-update";
  await evaluate(() => document.querySelector(".apiRow .slotActions button:nth-child(2)").click());
  await until(() => !!document.querySelector(".apiRow select"));
  await evaluate(() => {
    const model = document.querySelector(".apiRow select");
    model.value = "model-two";
    model.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await until(() => document.querySelector('[name="model"]')?.value === "model-two");
  check(await evaluate(() => {
    const key = document.querySelector('[name="apiKey"]');
    if (key.type !== "password" || key.value || key.required) return false;
    key.form.requestSubmit();
    return true;
  }));
  await until(() => !document.querySelector("form.modal"));
  step = "revision-bound-update";
  check(calls.includes("bound-update"));
  step = "confirm-idle-delete";
  await evaluate(() => document.querySelector(".apiRow .slotActions .danger").click());
  await until(() => !!document.querySelector('input[name="confirmation"]'));
  check(await evaluate(() => {
    const field = document.querySelector('input[name="confirmation"]');
    field.value = "other";
    if (field.checkValidity()) return false;
    field.value = "studio";
    field.form.requestSubmit();
    return true;
  }));
  await until(() => !document.querySelector("form.modal"));
  step = "bound-idle-delete";
  check(calls.includes("bound-apiDelete") && !calls.includes("delete") && !calls.includes("login"));
  step = "create-type-picker";
  await evaluate(() => [...document.querySelectorAll("button")].find(b => b.textContent.includes("新建槽位")).click());
  await until(() => !!document.querySelector("form.modal"));
  check(await evaluate(() => {
    const select = document.querySelector("form.modal select");
    if (select.value !== "account" || document.querySelector('[name="apiKey"]')) return false;
    select.value = "api";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }));
  step = "new-api-input";
  await until(() => !!document.querySelector('[name="apiKey"]'));
  check(await evaluate(() => {
    const key = document.querySelector('[name="apiKey"]');
    const agent = document.querySelector('[name="cli"]');
    return key.required && key.type === "password" && !key.value && agent.options.length === 2 &&
      [...agent.options].every(option => !option.disabled) && !document.querySelector('[name="baseUrl"]').required;
  }));
  step = "create-clears-input-on-failure";
  await evaluate(() => {
    const form = document.querySelector("form.modal");
    const value = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    for (const [name, text] of [["profile", "demo-api"], ["model", "model-one"], ["apiKey", crypto.randomUUID()]]) {
      const el = form.elements.namedItem(name);
      value.call(el, text);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  await evaluate(() => document.querySelector("form.modal").requestSubmit());
  await until(() => document.querySelector('[name="apiKey"]')?.value === "");
  check(calls.includes("create-submitted") && !calls.includes("create") && !calls.includes("login"));

  step = "gateway-only";
  await render("gateway-only", 1140, 760);
  await until(() => !!document.querySelector('button[title="检查并部署节点"]'));
  await evaluate(() => document.querySelector('button[title="检查并部署节点"]').click());
  await until(() => !!document.querySelector(".initialize input:checked"));
  await evaluate(() => document.querySelector(".initialize .right button.primary").click());
  await until(() => document.querySelector(".initialize")?.textContent.includes("可继续安装"));
  check(await evaluate(() => {
    const card = document.querySelector(".initialize");
    const xfce = card.querySelector('[aria-label="远程桌面 · XFCE"]');
    return !card.textContent.includes("部署完成") && !!xfce && !xfce.disabled && !xfce.checked;
  }));
  step = "resume-window";
  await render("resume", 1140, 760);
  step = "resume-before-account";
  await until(() => !!document.querySelector(".initialize input:checked"));
  step = "resume-selection";
  await capture("resume-selection");
  check(await evaluate(() => {
    const card = document.querySelector(".initialize");
    const selected = [...card.querySelectorAll("input:checked")].map(el => el.getAttribute("aria-label"));
    if (selected.join(",") !== "远程桌面 · XFCE,桌面自动登录" || card.textContent.includes("部署完成") ||
        !card.textContent.includes("网关已就绪") || !card.textContent.includes("现已恢复") ||
        card.textContent.includes("无法建立 SSH 连接")) return false;
    card.querySelector(".right button.primary").click();
    return true;
  }));
  step = "apt-failure-stays-open";
  await until(() => !!document.querySelector('.initialize [role="alert"]'));
  check(calls.includes("resume-desktop") && await evaluate(() => {
    const card = document.querySelector(".initialize");
    return /APT/.test(card.textContent) && card.textContent.includes("需检查") && !card.textContent.includes("部署完成");
  }));
  step = "install-and-verify-before-account";
  await render("progress", 1140, 760);
  await until(() => !!document.querySelector(".initialize input:checked"));
  await evaluate(() => document.querySelector(".initialize .right button.primary").click());
  await until(() => document.querySelector(".initProgress")?.textContent.includes("正在安装 XFCE 和 xrdp"));
  const sendPhase = (phase, desktop) => current.webContents.send("vag:event", {
    type: "deployProgress", id: config.id, phase, components: { gateway: "ready", desktop, account: "missing", vpb: "missing" },
  });
  assert.ok(await evaluate(() => document.querySelector(".initList").textContent.includes("安装中")));
  sendPhase("apt", "missing");
  await until(() => document.querySelector(".initProgress")?.textContent.includes("已完成 APT 安装"));
  sendPhase("verifyDesktop", "blocked");
  await until(() => document.querySelector(".initProgress")?.textContent.includes("回环监听和证书指纹"));
  check(await evaluate(() => {
    const card = document.querySelector(".initialize");
    return card.textContent.includes("核验中") && !card.textContent.includes("部署完成") &&
      !card.textContent.includes("正在配置独立桌面用户") && card.querySelector(".right button").disabled;
  }));
  step = "verified-deployment-completes";
  sendPhase("account", "ready");
  await until(() => document.querySelector(".initList")?.textContent.includes("配置中"));
  finishDeployment({ ok: true, inventory: { ...inventory, desktop: "ready", desktopPackages: "installed", account: "ready" } });
  await until(() => document.querySelector(".initialize h3")?.textContent === "部署完成");
  check(await evaluate(() => document.querySelectorAll(".initList small.ready").length === 3 &&
    document.querySelector(".initialize").textContent.includes("已完成 APT 安装")));
  for (const mode of ["remote-browser", "client-proxy"]) {
    step = "login-" + mode;
    await render("login", 550, 540);
    await until(() => !!document.querySelector(".loginLocation"));
    if (mode === "remote-browser") await capture("login-choice");
    const defaultMode = await evaluate(() => document.querySelector('input[type="radio"]:checked').value);
    if (mode === "client-proxy") await evaluate(() => document.querySelector('[value="client-proxy"]').click());
    await evaluate(() => document.querySelector("form").requestSubmit());
    await new Promise(resolve => setTimeout(resolve, 100));
    check(defaultMode === "remote-browser" && calls.at(-1) === mode);
  }
  step = "unsupported-node";
  await render("login-old", 870, 885);
  await until(() => !!document.querySelector('.locationPicker [role="alert"]'));
  check(await evaluate(() => document.querySelector("form .primary").disabled &&
    document.querySelector('[role="alert"]').textContent.includes("请升级 VAG 服务端")));
}
function finish(ok, err) {
  const result = { ok, passed, ...(ok ? {} : { failed: step, diagnostics, commands: calls,
    reason: err?.name, code: typeof err?.code === "string" && /^[A-Z_]+$/.test(err.code) ? err.code : undefined,
    line: err?.stack?.match(/renderer-smoke\.cjs:(\d+)/)?.[1] }) };
  writeFileSync(join(out, "renderer-smoke.json"), JSON.stringify(result, null, 2));
  current?.destroy();
  app.exit(ok ? 0 : 1);
}
setTimeout(() => finish(false), 45000).unref();
app.whenReady().then(run).then(() => finish(true), err => finish(false, err));
