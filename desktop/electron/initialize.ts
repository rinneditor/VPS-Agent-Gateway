import { execFile } from "node:child_process";
import type { NodeConfig, Inventory, DeployPlan, DeployPhase } from "../shared";
import { proxyMode } from "../shared";
import { check, Fault } from "./store";
import { ssh, options, sshError, forward, Gateway } from "./tunnel";
import { bindVpb, importVpb, poolFor } from "./vpb";
import { probeRoute } from "./route";
import { CLI_IDS } from "vps-agent-gateway/protocol";
import type { AgentStatus } from "../shared";
import agentScript from "./agent-cli.py";
import script from "./initialize.py";
import { newer, stable } from "./vpb-release";
import account from "./desktop-account.py";

declare const __VAG_PAYLOAD__: string;
declare const __GATEWAY_VERSION__: string;
type Step = "cliStatus" | "cliInstall" | "desktopVersions" | "desktopUpgrade" | "version" | "upgrade" | "inspect" | "gateway" | "desktop" | "account";
const errors = [
  "CLI_INSTALL", "CLI_CHANGED", "CLI_EXTERNAL", "CLI_NPM",
  "DESKTOP_MISSING", "DESKTOP_PLAN", "DESKTOP_APT", "DESKTOP_SUDO", "RDP_BUSY",
  "GATEWAY_MISSING", "GATEWAY_BUSY", "GATEWAY_RESTORED", "GATEWAY_RECOVERY",
  "DEPLOY_CHECK",
  "DEPLOY_BUSY",
  "DEPLOY_PLATFORM",
  "DEPLOY_CONFLICT",
  "DEPLOY_DISK",
  "DEPLOY_SWAP",
  "DEPLOY_GATEWAY",
  "DEPLOY_DESKTOP",
  "RDP_ACCOUNT",
  "DEPLOY_FAILED",
];
export function setupScript(step: Step, expected = "") {
  if (step === "upgrade") check(stable.test("v" + expected) && stable.test("v" + __GATEWAY_VERSION__), "DEPLOY_CONFLICT");
  if (step === "desktopUpgrade") check(/^[a-f0-9]{64}$/.test(expected), "DEPLOY_CONFLICT");
  let source = script;
  if (step === "cliStatus" || step === "cliInstall") {
    source = source.replace("# AGENT_CLI_SOURCE", () => agentScript);
    if (step === "cliInstall") {
      const row = parseAgents(expected).find(a => a.managed && canInstallAgent(a));
      check(row, "CLI_CHANGED");
      source = source.replace("CLI_NAME", row.cli).replace("CLI_BEFORE", row.current).replace("CLI_TARGET", row.latest);
    }
    expected = "";
  }
  return source
    .replace("DESKTOP_DIGEST", step === "desktopUpgrade" ? expected : "")
    .replace("ACCOUNT_SOURCE", Buffer.from(account).toString("base64"))
    .replace("EXPECTED_VERSION", expected)
    .replace("TARGET_VERSION", __GATEWAY_VERSION__)
    .replace("SERVER_PAYLOAD", step === "gateway" || step === "upgrade" ? __VAG_PAYLOAD__ : "");
}
export function inventory(raw: string): Inventory {
  try {
    const { gateway, desktop, account, vpb, ubuntu, memory, disk, sudo, swap, supported } = JSON.parse(raw);
    check([gateway, desktop, account, vpb].every((x) => ["missing", "ready", "blocked"].includes(x)));
    check([memory, disk].every((x) => Number.isSafeInteger(x) && x >= 0));
    check(
      [sudo, swap, supported].every((x) => typeof x === "boolean") &&
        ["", "22.04", "24.04", "26.04"].includes(ubuntu),
    );
    return { gateway, desktop, account, vpb, ubuntu, memory, disk, sudo, swap, supported };
  } catch {
    throw new Fault("DEPLOY_CHECK");
  }
}
async function remote(node: NodeConfig, signal: AbortSignal, step: Step, expected = "") {
  signal.throwIfAborted();
  const lease = await poolFor(node, "gateway")?.acquire(signal);
  try {
    const { args, env } = options(node);
    return await new Promise<string>((resolve, reject) => {
      const child = execFile(
        ssh,
        [...args, "-o", "ClearAllForwardings=yes", node.sshAlias, "/usr/bin/python3 -I - " + step],
        {
          signal: lease ? AbortSignal.any([signal, lease.dead]) : signal,
          env,
          windowsHide: true,
          timeout: step === "cliStatus" || step === "desktopVersions" || step === "version" || step === "inspect" ? 55000 : 1800000,
          maxBuffer: 16384,
        },
        (err, out, stderr) => {
          if (err)
            return reject(
              err.code === 255
                ? sshError(stderr, node)
                : new Fault(
                    err.killed ? "DEPLOY_TIMEOUT" : step === "inspect" ? "DEPLOY_CHECK" : "DEPLOY_FAILED",
                  ),
            );
          const result = out.trim();
          if (errors.includes(result)) return reject(new Fault(result));
          resolve(result);
        },
      );
      child.stdin?.on("error", () => {}).end(setupScript(step, expected));
    });
  } finally {
    await lease?.release();
  }
}
export async function inspectNode(node: NodeConfig, signal: AbortSignal) {
  return inventory(await remote(node, signal, "inspect"));
}
export function validatePlan(node: NodeConfig, state: Inventory, plan: DeployPlan) {
  check(state.supported && state.sudo, "DEPLOY_PLATFORM");
  check(!plan.gateway || state.desktop !== "blocked", "DEPLOY_CONFLICT");
  for (const k of ["gateway", "desktop", "account", "vpb"] as const)
    if (plan[k]) check(state[k] === "missing", "DEPLOY_CONFLICT");
  check(!(plan.desktop || plan.account) || plan.gateway || state.gateway === "ready", "DEPLOY_CONFLICT");
  check(!plan.account || plan.desktop || state.desktop === "ready", "DEPLOY_CONFLICT");
  check(!plan.vpb || proxyMode(node) === "direct", "DEPLOY_CONFLICT");
  const need = (plan.gateway ? (state.swap ? 1024 : 3074) : 0) + (plan.desktop ? 1024 : 0);
  check(state.disk >= need, "DEPLOY_DISK");
}
async function verify(node: NodeConfig, signal: AbortSignal, desktop: boolean) {
  const g = new Gateway(node, await forward(node, 8000, signal));
  try {
    await g.refresh();
    const info = await g.request((c, s) => c.info(s));
    check(!desktop || info.desktop?.ready, "DEPLOY_DESKTOP");
  } finally {
    await g.close();
  }
}
async function accelerate(node: NodeConfig, signal: AbortSignal) {
  const temp: NodeConfig = { ...node, proxyMode: "vpb", vpbProtocol: "auto" };
  const profile = await importVpb(temp, signal, { port: 443 });
  bindVpb(
    temp,
    () => profile,
    () => {},
  );
  await probeRoute(temp, signal);
}
export async function deployNode(
  node: NodeConfig,
  signal: AbortSignal,
  plan: DeployPlan,
  progress: (phase: DeployPhase) => void,
  api = {
    inspectNode, verify, accelerate,
    remote: (node: NodeConfig, signal: AbortSignal, step: "gateway" | "desktop" | "account") =>
      remote(node, signal, step),
  },
) {
  progress("inspect");
  const state = await api.inspectNode(node, signal);
  validatePlan(node, state, plan);
  for (const step of ["gateway", "desktop", "account"] as const) {
    if (!plan[step]) continue;
    signal.throwIfAborted();
    progress(step);
    check((await api.remote(node, signal, step)) === "OK", "DEPLOY_FAILED");
  }
  if (plan.vpb) {
    signal.throwIfAborted();
    progress("vpb");
    await api.accelerate(node, signal);
  }
  signal.throwIfAborted();
  progress("verify");
  if (plan.gateway || plan.desktop || plan.account)
    await api.verify(node, signal, plan.desktop || plan.account);
  const final = await api.inspectNode(node, signal);
  for (const k of ["gateway", "desktop", "account", "vpb"] as const)
    if (plan[k]) check(final[k] === "ready", "DEPLOY_FAILED");
  return final;
}

export async function manageGateway(
  node: NodeConfig,
  signal: AbortSignal,
  confirm?: (from: string, to: string) => Promise<boolean>,
  execute = remote,
) {
  const installed = await execute(node, signal, "version");
  const current = "v" + installed, latest = "v" + __GATEWAY_VERSION__;
  check(stable.test(current) && stable.test(latest), "DEPLOY_CHECK");
  const canUpgrade = newer(latest, current);
  if (!confirm) return { current, latest, kind: "stable" as const, canUpgrade };
  check(canUpgrade, "DEPLOY_CONFLICT");
  check(await confirm(current, latest), "DECLINED");
  signal.throwIfAborted();
  check((await execute(node, signal, "upgrade", installed)) === "OK", "DEPLOY_GATEWAY");
  return { current: latest, latest, kind: "stable" as const, canUpgrade: false };
}

export async function manageRemoteDesktop(
  node: NodeConfig, signal: AbortSignal,
  confirm?: (changes: string[]) => Promise<boolean>, execute = remote,
) {
  const read = async () => {
    const raw = await execute(node, signal, "desktopVersions");
    const { packages, digest } = JSON.parse(raw);
    check(typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest), "DEPLOY_CHECK");
    check(packages?.xrdp && packages["xfce4-session"] && packages.xorgxrdp, "DEPLOY_CHECK");
    const changes: string[] = [];
    for (const [name, pair] of Object.entries(packages)) {
      check(/^[a-z0-9-]{1,32}$/.test(name) && Array.isArray(pair) && pair.length === 2 &&
        pair.every(v => typeof v === "string" && /^[0-9A-Za-z.+:~-]{1,96}$/.test(v)), "DEPLOY_CHECK");
      if (pair[0] !== pair[1]) changes.push(name + "  " + pair[0] + " → " + pair[1]);
    }
    const current = "xrdp " + packages.xrdp[0] + " · XFCE 会话 " + packages["xfce4-session"][0];
    return { digest, update: { current, latest: changes.length ? changes.length + " 个组件" : current,
      packages: changes, canUpgrade: !!changes.length, kind: "stable" as const } };
  };
  const { update, digest } = await read();
  if (!confirm) return update;
  check(update.canUpgrade, "DEPLOY_CONFLICT");
  check(await confirm(update.packages), "DECLINED");
  signal.throwIfAborted();
  check(await execute(node, signal, "desktopUpgrade", digest) === "OK", "DESKTOP_APT");
  return (await read()).update;
}

export function parseAgents(raw: string): AgentStatus[] {
  const rows = JSON.parse(raw);
  check(Array.isArray(rows) && rows.length <= CLI_IDS.length, "DEPLOY_CHECK");
  return rows.map(row => {
    check(row && CLI_IDS.includes(row.cli) && typeof row.managed === "boolean" &&
      typeof row.current === "string" && typeof row.latest === "string" &&
      (row.current === "" || row.current === "unknown" || stable.test("v" + row.current)) &&
      (row.latest === "" || stable.test("v" + row.latest)), "DEPLOY_CHECK");
    return { cli: row.cli, current: row.current, latest: row.latest, managed: row.managed, wrapped: row.wrapped === true };
  });
}
export function canInstallAgent(row: AgentStatus) {
  return row.managed && !!row.latest && (!row.current || newer("v" + row.latest, "v" + row.current));
}
export async function manageAgents(node: NodeConfig, signal: AbortSignal,
  cli: AgentStatus["cli"] | undefined, confirm: (row: AgentStatus) => Promise<boolean>, execute = remote) {
  const read = async () => {
    const rows = parseAgents(await execute(node, signal, "cliStatus"));
    check(CLI_IDS.every(id => rows.some(row => row.cli === id)), "DEPLOY_CHECK");
    return rows;
  };
  const rows = await read();
  if (!cli) return rows;
  const row = rows.find(r => r.cli === cli);
  check(row && canInstallAgent(row), "CLI_CHANGED");
  check(await confirm(row), "DECLINED");
  signal.throwIfAborted();
  check(await execute(node, signal, "cliInstall", JSON.stringify([row])) === "OK", "CLI_INSTALL");
  const after = await read();
  check(after.some(r => r.cli === cli && r.current === row.latest), "CLI_CHANGED");
  return after;
}
