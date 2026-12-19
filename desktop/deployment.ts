import { proxyMode, type Deployment, type DeployPhase, type DeployPlan, type Inventory, type NodeConfig } from "./shared";

export const components = ["gateway", "desktop", "account", "vpb"] as const;
const phases: DeployPhase[] = [...components, "inspect", "apt", "verifyDesktop", "verify"];
const failures = new Set([
  "DEPLOY_PLATFORM", "DEPLOY_CHECK", "DEPLOY_BUSY", "DEPLOY_CONFLICT", "DEPLOY_DISK", "DEPLOY_SWAP",
  "DEPLOY_GATEWAY", "DEPLOY_DESKTOP", "DEPLOY_DESKTOP_DEPS", "DEPLOY_DESKTOP_NOT_RUN",
  "DESKTOP_APT", "DEPLOY_TIMEOUT", "DEPLOY_FAILED", "RDP_ACCOUNT", "SSH_DOWN", "SSH_KEY", "SSH_PROXY",
  "HOST_KEY", "CONNECTION", "VPB_INSTALL", "VPB_UNREACHABLE", "VPB_DOWN", "VPB_BUSY", "VPB_TIMEOUT",
]);

export function componentStates({ gateway, desktop, account, vpb }: NonNullable<Deployment["components"]>) {
  return { gateway, desktop, account, vpb };
}

// Store only the approved plan, fixed progress markers and public component states.
export function readDeployment(value: unknown): Deployment | undefined {
  const d = value as Deployment | undefined;
  if (!d?.plan || !phases.includes(d.phase) || !components.every(k => typeof d.plan[k] === "boolean")) return;
  const { gateway, desktop, account, vpb } = d.plan;
  const saved: Deployment = { plan: { gateway, desktop, account, vpb }, phase: d.phase };
  if (d.components && components.every(k => ["missing", "ready", "blocked"].includes(d.components![k])))
    saved.components = componentStates(d.components);
  if (d.apt === true) saved.apt = true;
  if (d.failure) saved.failure = failures.has(d.failure) ? d.failure : "DEPLOY_FAILED";
  return saved;
}

export function remainingPlan(node: NodeConfig, s: Inventory, pending?: Deployment): DeployPlan {
  const wanted = pending?.plan;
  const gateway = s.gateway === "missing" && s.desktop !== "blocked" &&
    (!wanted || wanted.gateway || wanted.desktop || wanted.account);
  const canDesktop = s.gateway === "ready" || gateway;
  const desktop = canDesktop && s.desktop === "missing" && !!(wanted?.desktop || wanted?.account);
  const account = canDesktop && (s.desktop === "ready" || desktop) && s.account === "missing" && !!wanted?.account;
  const vpb = proxyMode(node) === "direct" && s.vpb === "missing" && !!wanted?.vpb;
  return { gateway, desktop, account, vpb };
}

export function satisfied(s: Inventory, plan: DeployPlan) {
  return components.every(k => !plan[k] || s[k] === "ready") &&
    (!(plan.desktop || plan.account) || (s.gateway === "ready" && s.desktop === "ready"));
}

export function desktopIssue(pending?: Deployment) {
  if (!pending || !(pending.plan.desktop || pending.plan.account)) return;
  if (pending.components?.gateway === "ready" && pending.components.desktop === "ready") return;
  if (pending.failure === "DESKTOP_APT" || pending.failure === "DEPLOY_DESKTOP_NOT_RUN") return pending.failure;
  return pending.components?.desktop === "missing" ? "DEPLOY_DESKTOP_DEPS" : "DEPLOY_DESKTOP";
}

export function failedDeployment(pending: Deployment, failure: string): Deployment {
  const last = { ...pending, failure };
  if ((pending.plan.desktop || pending.plan.account) && pending.components &&
      (pending.phase === "verifyDesktop" || pending.phase === "verify" || failure === "DEPLOY_DESKTOP" ||
        failure === "DEPLOY_DESKTOP_DEPS")) {
    last.components = { ...pending.components, desktop: failure === "DEPLOY_DESKTOP_DEPS" ? "missing" : "blocked" };
  }
  return last;
}
