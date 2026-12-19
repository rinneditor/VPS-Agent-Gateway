import type {
  ActiveRunInfo,
  ProfileAuthStatus,
  ProfileSummary,
  BrowserStreamEvent,
} from "vps-agent-gateway/protocol";
import { apiOps, type DesktopInfo } from "./profiles";

export type ProxyMode = "direct" | "desktop" | "all" | "vpb" | "vpb-desktop";
export type VpbProtocol = "auto" | "hysteria2" | "anytls";
export interface NodeConfig {
  proxyMode?: ProxyMode;
  vpbProtocol?: VpbProtocol;
  id: string;
  name: string;
  sshAlias: string;
  sshUser?: string;
  sshPort?: number;
  identityFile?: string;
  sshProxyUrl?: string;
  sshProxyTarget?: string;
  clientProxyUrl?: string;
  rdpLocalPort?: number;
}
// Existing nodes preserve the original SSH behavior until explicitly edited.
export function sshBinding(n: NodeConfig) {
  return n.sshUser ? JSON.stringify([n.sshAlias, n.sshPort, n.sshUser, n.identityFile]) : n.sshAlias;
}
export function proxyMode(node: NodeConfig): ProxyMode {
  return node.proxyMode ?? (node.sshProxyUrl ? "all" : "direct");
}
export function isVpb(node: NodeConfig) {
  return node.proxyMode === "vpb" || node.proxyMode === "vpb-desktop";
}
export function lineName(node: NodeConfig, channel: "gateway" | "desktop") {
  return !viaProxy(node, channel) ? "直连" : isVpb(node) ? "VPB" : "代理";
}
export function viaProxy(node: NodeConfig, channel: "gateway" | "desktop") {
  const mode = proxyMode(node);
  return (
    mode === "vpb" ||
    mode === "all" ||
    (channel === "desktop" && (mode === "desktop" || mode === "vpb-desktop"))
  );
}
export type RouteCheck =
  | { status: "checking"; protocol?: Exclude<VpbProtocol, "auto"> }
  | { status: "ok"; ms: number; at: number; protocol?: Exclude<VpbProtocol, "auto"> }
  | { status: "failed"; code: string; at: number };
export interface View {
  deployment?: Deployment;
  desktopAvailable?: boolean;
  vpbActive?: Exclude<VpbProtocol, "auto">;
  gatewayMs?: number;
  desktopCheck?: RouteCheck;
  config: NodeConfig;
  state: "offline" | "connecting" | "online" | "retry" | "paused";
  info?: DesktopInfo;
  profiles?: ProfileSummary[];
  runs?: ActiveRunInfo[];
  auth: Record<string, ProfileAuthStatus>;
  cancelling: string[];
  error?: string;
  last?: number;
  desktopError?: string;
  rdp?: {
    stage: "checking" | "forwarded" | "opened" | "starting" | "connected" | "session";
    port?: number;
    embedded?: boolean;
    detached?: boolean;
    mode?: "dynamic" | "actual" | "fit";
  };
}
export type VpbPhase = "checking" | "installing" | "importing" | "verifying";
export type ComponentState = "ready" | "missing" | "blocked";
export type Inventory = {
  desktopPackages?: "missing" | "installed" | "unknown" | "conflict";
  desktopFingerprint?: string;
  gateway: ComponentState;
  desktop: ComponentState;
  account: ComponentState;
  vpb: ComponentState;
  ubuntu: string;
  memory: number;
  disk: number;
  sudo: boolean;
  swap: boolean;
  supported: boolean;
};
export type DeployPlan = { gateway: boolean; desktop: boolean; account: boolean; vpb: boolean };
export type DeployPhase = keyof DeployPlan | "inspect" | "apt" | "verifyDesktop" | "verify";
export type Deployment = {
  plan: DeployPlan;
  phase: DeployPhase;
  components?: Pick<Inventory, keyof DeployPlan>;
  apt?: boolean;
  failure?: string;
};
export type DesktopUpdate = {
  type: "desktopUpdate";
  stage: "checking" | "available" | "downloading" | "verifying" | "installing" | "current" | "failed" | "cancelled";
  current: string;
  version: string;
  size: number;
  bytes: number;
  message: string;
};
export type Notice =
  | DesktopUpdate
  | { type: "deployProgress"; id: string; phase: DeployPhase; components?: Deployment["components"] }
  | { type: "vpbProgress"; phase: VpbPhase }
  | { type: "openDesktop"; id: string }
  | { type: "nodes"; nodes: View[] }
  | BrowserStreamEvent
  | {
      type: "login";
      title: string;
      remote: boolean;
      phase: "choose" | "waiting" | "ready" | "code" | "checking" | "success" | "failure";
      remoteAvailable?: boolean;
      message: string;
    };
export type ConnectionInfo = { host: string; port: number; username: string; identityFile?: string; ambiguous?: boolean; customRoute: boolean };
export const mainOps = [
  "connectionInfo", "copyConnection", "copyToken", "importCoWork",
  "discoverDesktop",
  "checkDesktopUpdate",
  "downloadDesktopUpdate",
  "cancelDesktopUpdate",
  "init",
  "save",
  "pickIdentity",
  "generateKey",
  "copyPublicKey",
  "showPublicKey",
  "inspectNode",
  "checkRemoteDesktop",
  "upgradeRemoteDesktop",
  "checkAgents", "installAgent",
  "checkGateway",
  "upgradeGateway",
  "checkVpb",
  "upgradeVpb",
  "deployNode",
  "remove",
  "connect",
  "disconnect",
  "refresh",
  "checkRoute",
  "rdp",
  "external",
  "viewport",
  "display",
  "forward",
  "endRdp",
  "copy",
  "setup",
  "diagnose",
  ...apiOps,
  "create",
  "auth",
  "clear",
  "logout",
  "delete",
  "login",
  "remote",
  "proxy",
  "cancel",
  "quit",
] as const;
export const loginOps = ["init", "begin", "input", "tab", "clipboard", "code", "ack", "close"] as const;
export type Operation = (typeof mainOps)[number] | (typeof loginOps)[number];
export type GeneratedKey = { path: string; fingerprint: string };
export type VpbUpdate = ComponentUpdate;
export type AgentStatus = {
  cli: import("vps-agent-gateway/protocol").CliId;
  current: string;
  latest: string;
  managed: boolean;
  wrapped?: boolean;
};
export type ComponentUpdate = {
  packages?: string[];
  current: string;
  latest: string;
  kind: "none" | "offline" | "stable";
  canUpgrade: boolean;
};
export interface Bridge {
  call(
    action: Operation,
    args?: Record<string, unknown>,
  ): Promise<{
    ok: boolean;
    error?: string;
    id?: string;
    path?: string;
    connection?: ConnectionInfo;
    agents?: AgentStatus[];
    models?: string[];
    generated?: GeneratedKey;
    inventory?: Inventory;
    deployment?: Deployment;
    update?: ComponentUpdate;
  }>;
  listen(fn: (event: Notice) => void): () => void;
}
declare global {
  interface Window {
    vag: Bridge;
  }
}
export function profileKey(p: ProfileSummary) {
  return p.id + ":" + (p.instanceId ?? p.createdAt);
}
