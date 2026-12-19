import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { DesktopStatus } from "vps-agent-gateway/protocol";
import { componentStates, desktopIssue, failedDeployment, readDeployment, remainingPlan, satisfied } from "../deployment";
import { deployNode, inspectDeployment, inventory, validatePlan, verifyDesktop } from "../electron/initialize";
import { Fault, Store } from "../electron/store";
import type { Deployment, DeployPhase, Inventory } from "../shared";

const node = { id: "one", name: "Node", sshAlias: "demo-server" };
const signal = new AbortController().signal;
const missing: Inventory = {
  gateway: "missing", desktop: "missing", desktopPackages: "missing", account: "missing", vpb: "missing",
  ubuntu: "24.04", memory: 2048, disk: 12000, swap: true, sudo: true, supported: true,
};
const full = { gateway: true, desktop: true, account: true, vpb: false };
const desktopOnly = { ...full, gateway: false, account: false };
const ready: DesktopStatus = {
  installed: true, ready: true, protocol: "rdp", status: "ready", listenHost: "127.0.0.1",
  port: 3389, certificateFingerprint: "ab".repeat(32),
};

function machine(initial: Inventory = missing) {
  const events: string[] = [], phases: DeployPhase[] = [];
  const state = { ...initial };
  const api = {
    async inspectNode() { events.push("inspect"); return { ...state }; },
    async verify() { events.push("info"); verifyDesktop(ready); },
    async accelerate() { events.push("vpb"); state.vpb = "ready" as const; },
    async remote(_node: unknown, _signal: unknown, step: "gateway" | "desktop" | "account"): Promise<string> {
      events.push(step);
      state[step] = "ready";
      if (step !== "desktop") return "OK";
      state.desktopPackages = "installed";
      return "APT_OK";
    },
  };
  const deploy = (plan = full) => deployNode(node, signal, plan, phase => phases.push(phase), api);
  return { api, state, events, phases, deploy };
}

test("24 · deployment inspects after each change and checks the gateway desktop before account", async () => {
  const m = machine();
  const result = await m.deploy();
  assert.deepEqual(m.events, ["inspect", "gateway", "inspect", "desktop", "inspect", "info",
    "account", "inspect", "inspect", "info"]);
  assert.deepEqual(m.phases, ["inspect", "gateway", "desktop", "apt", "verifyDesktop", "account", "verify"]);
  assert.deepEqual(componentStates(result), { gateway: "ready", desktop: "ready", account: "ready", vpb: "missing" });
  assert.ok(satisfied(result, full));
  const desktop = machine({ ...missing, gateway: "ready" });
  desktop.api.remote = async () => {
    desktop.events.push("desktop");
    Object.assign(desktop.state, { desktopPackages: "installed", desktop: "ready" });
    return "APT_LEGACY_OK";
  };
  await desktop.deploy(desktopOnly);
  assert.deepEqual(desktop.events, ["inspect", "desktop", "inspect", "info", "inspect"]);
});

test("24 · a disconnected first installation resumes only missing components across app restarts", async t => {
  const folder = mkdtempSync(join(process.env.VAG_TEST_TMP ?? tmpdir(), "deploy-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = new Store(folder);
  store.save(node);
  const first = machine();
  const install = first.api.remote;
  first.api.remote = async (...args) => { await install(...args); throw new Fault("SSH_DOWN"); };
  let pending: Deployment = { plan: full, phase: "inspect" };
  await assert.rejects(deployNode(node, signal, full, (phase, state) => {
    pending = { ...pending, phase, components: state && componentStates(state) };
    store.rememberDeployment(node.id, pending);
  }, first.api), /SSH_DOWN/);
  assert.equal(new Store(folder).records.get(node.id)?.deployment?.phase, "gateway");
  store.rememberDeployment(node.id, { ...pending, failure: "SSH_DOWN", extra: "private-marker" } as Deployment);
  assert.equal(readFileSync(store.path, "utf8").includes("private-marker"), false);
  const resumed = new Store(folder);
  const recovery = resumed.records.get(node.id)?.deployment;
  assert.equal(recovery?.failure, "SSH_DOWN");
  assert.deepEqual(componentStates(first.state), { gateway: "ready", desktop: "missing", account: "missing", vpb: "missing" });
  assert.ok(!satisfied(first.state, full));
  const plan = remainingPlan(node, first.state, recovery);
  assert.deepEqual(plan, { ...full, gateway: false });
  const next = machine(first.state);
  assert.ok(satisfied(await next.deploy(plan), full));
  assert.ok(!next.events.includes("gateway"));
  assert.ok(next.events.includes("desktop"));
  resumed.save({ ...node, name: "Renamed" });
  assert.deepEqual(new Store(folder).records.get(node.id)?.deployment, recovery);
  resumed.save({ ...node, sshAlias: "another" });
  assert.equal(new Store(folder).records.get(node.id)?.deployment, undefined);
  assert.equal(readDeployment({ ...pending, failure: "private-marker" })?.failure, "DEPLOY_FAILED");
  assert.equal(readDeployment({ ...pending, phase: "private-marker" }), undefined);
});

test("24 · gateway-only plans never satisfy an outstanding desktop or automatic-login request", () => {
  const gateway = { ...missing, gateway: "ready" as const };
  assert.deepEqual(remainingPlan(node, missing), { ...full, account: false, desktop: false });
  assert.equal(satisfied(gateway, desktopOnly), false);
  assert.throws(() => validatePlan(node, gateway, { ...desktopOnly, desktop: false, account: true }), /DEPLOY_CONFLICT/);
  const blocked = { ...gateway, desktop: "blocked", desktopPackages: "installed" } as const;
  assert.throws(() => validatePlan(node, blocked, desktopOnly), /DEPLOY_DESKTOP$/);
  assert.deepEqual(remainingPlan(node, blocked, { plan: full, phase: "desktop" }),
    { gateway: false, desktop: false, account: false, vpb: false });
  assert.throws(() => inventory(JSON.stringify({ ...blocked, desktop: "ready", desktopPackages: "missing" })));
});

test("24 · absent APT evidence, package lock, missing dependencies and failed services stop before account", async () => {
  for (const code of ["DEPLOY_DESKTOP_NOT_RUN", "DESKTOP_APT", "DEPLOY_DESKTOP_DEPS", "DEPLOY_DESKTOP"]) {
    const m = machine({ ...missing, gateway: "ready" });
    m.api.remote = async (_n, _s, step) => {
      m.events.push(step);
      if (code === "DESKTOP_APT") throw new Fault(code);
      if (code === "DEPLOY_DESKTOP_NOT_RUN") return "OK";
      if (code === "DEPLOY_DESKTOP") Object.assign(m.state, { desktopPackages: "installed", desktop: "blocked" });
      return "APT_OK";
    };
    await assert.rejects(m.deploy({ ...full, gateway: false }), { message: code });
    assert.ok(!m.events.includes("account") && !m.events.includes("info"));
    assert.equal(m.phases.includes("apt"), code === "DEPLOY_DESKTOP" || code === "DEPLOY_DESKTOP_DEPS");
  }
});

test("24 · missing or inconsistent GET /v1/info desktop evidence prevents automatic login", async () => {
  for (const patch of [undefined, { status: "stopped" }, { ready: false }, { installed: false },
    { protocol: "other" }, { listenHost: "0.0.0.0" }, { port: 3390 }, { certificateFingerprint: "" },
    { certificateFingerprint: "g".repeat(64) }]) {
    const m = machine();
    m.api.verify = async () => verifyDesktop(patch && { ...ready, ...patch } as DesktopStatus);
    await assert.rejects(m.deploy(), /DEPLOY_DESKTOP$/);
    assert.ok(!m.events.includes("account"));
  }
});

test("24 · a failed account setup leaves a verified desktop ready and retry skips APT", async () => {
  const m = machine();
  const install = m.api.remote;
  m.api.remote = async (...args) => {
    if (args[2] === "account") throw new Fault("RDP_ACCOUNT");
    return install(...args);
  };
  await assert.rejects(m.deploy(), /RDP_ACCOUNT/);
  const plan = remainingPlan(node, m.state, { plan: full, phase: "account", failure: "RDP_ACCOUNT", apt: true });
  assert.deepEqual(plan, { gateway: false, desktop: false, account: true, vpb: false });
  const retry = machine(m.state);
  assert.ok(satisfied(await retry.deploy(plan), full));
  assert.deepEqual(retry.events, ["inspect", "info", "account", "inspect", "inspect", "info"]);
  assert.ok(!retry.phases.includes("apt"));
});

test("24 · reconnect compares CLI and gateway certificates and never promotes a provisional desktop", async () => {
  const installed: Inventory = { ...missing, gateway: "ready", desktop: "ready", desktopPackages: "installed",
    desktopFingerprint: ready.certificateFingerprint };
  const pending: Deployment = { phase: "verifyDesktop", plan: full, components: componentStates(installed) };
  assert.equal(desktopIssue(failedDeployment(pending, "SSH_DOWN")), "DEPLOY_DESKTOP");
  assert.equal(desktopIssue(failedDeployment({ ...pending, phase: "account" }, "RDP_ACCOUNT")), undefined);
  assert.equal(desktopIssue(failedDeployment(pending, "DEPLOY_DESKTOP_DEPS")), "DEPLOY_DESKTOP_DEPS");
  assert.equal(desktopIssue({ ...pending, failure: "DESKTOP_APT", components: componentStates(missing) }), "DESKTOP_APT");
  assert.throws(() => inventory(JSON.stringify({ ...installed, desktopFingerprint: undefined })), /DEPLOY_CHECK/);
  for (const matched of [false, true]) {
    const result = await inspectDeployment(node, signal, {
      async inspectNode() { return inventory(JSON.stringify(installed)); },
      async verify(_node, _signal, checked, fingerprint) {
        assert.ok(checked);
        assert.equal(fingerprint, ready.certificateFingerprint);
        verifyDesktop({ ...ready, certificateFingerprint: matched ? fingerprint : "ff".repeat(32) }, fingerprint);
      },
    });
    assert.equal(result.desktop, matched ? "ready" : "blocked");
    assert.equal(result.desktopFingerprint, matched ? ready.certificateFingerprint : undefined);
  }
});
