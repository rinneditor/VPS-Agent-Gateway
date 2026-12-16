import { execFile } from "node:child_process";
import type { NodeConfig, Inventory, DeployPlan, DeployPhase } from "../shared";
import { proxyMode } from "../shared";
import { check, Fault } from "./store";
import { ssh, options, sshError, forward, Gateway } from "./tunnel";
import { bindVpb, importVpb, poolFor } from "./vpb";
import { probeRoute } from "./route";
import script from "./initialize.py";
import account from "./desktop-account.py";

declare const __VAG_PAYLOAD__: string;
type Step = "inspect" | "gateway" | "desktop" | "account";
const errors = [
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
export function setupScript(step: Step) {
  return script
    .replace("ACCOUNT_SOURCE", Buffer.from(account).toString("base64"))
    .replace("SERVER_PAYLOAD", step === "gateway" ? __VAG_PAYLOAD__ : "");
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
async function remote(node: NodeConfig, signal: AbortSignal, step: Step) {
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
          timeout: step === "inspect" ? 55000 : 1800000,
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
      child.stdin?.on("error", () => {}).end(setupScript(step));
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
  api = { inspectNode, remote, verify, accelerate },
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
