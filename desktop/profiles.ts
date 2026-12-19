import type { ActiveRunInfo, ApiCli, ApiSlot, BrowserStatus, NodeInfoResponse, ProfileAuthStatus, ProfileSummary } from "vps-agent-gateway/protocol";

export const apiOps = ["apiModels", "apiTest", "apiCreate", "apiUpdate", "apiDelete"] as const;
export type ApiOperation = typeof apiOps[number];
export type DesktopInfo = Pick<NodeInfoResponse, "protocolVersion" | "gatewayVersion" | "buildId" |
  "capabilities" | "timezone" | "runners" | "desktop"> & { browser?: BrowserStatus; paired?: boolean };

export function isApiProfile(p: ProfileSummary) {
  return p.authType === "api" || p.api !== undefined || p.apiModel !== undefined;
}

export function supportsApi(info: DesktopInfo | undefined, cli: string) {
  const caps = info?.capabilities ?? [];
  return cli === "codex" ? caps.includes("codex-api") || caps.includes("codex-api-roles-v1")
    : cli === "claude-code" && caps.includes("claude-api-roles-v1");
}

export function canUseRemote(info?: DesktopInfo) {
  // Older gateways offered the authorization browser before browser-session was added.
  return !!info?.browser && !info.paired && ["stopped", "starting", "running", "stopping"].includes(info.browser.status);
}

export function loginLabel(auth?: ProfileAuthStatus) {
  return auth?.status === "authenticated" || auth?.status === "expired" ? "重新登录" : "登录";
}

export function apiBinding(slot: ApiSlot) {
  const { cli, profile, instanceId, revision } = slot;
  return { cli, profile, instanceId, revision };
}

const generation = /^[\w-]{1,128}$/;
export function validGeneration(value: unknown): value is string {
  return typeof value === "string" && generation.test(value);
}

export function validModel(cli: ApiCli, value: unknown): value is string {
  return typeof value === "string" && (cli === "codex" ? /^[a-zA-Z0-9][a-zA-Z0-9._:/+@-]{0,199}$/
    : /^[A-Za-z0-9._:/-]{1,128}$/).test(value);
}

function publicBase(value: string) {
  const url = URL.parse(value);
  return !!url && !url.username && !url.password && !url.search && !url.hash && !/[\s?#\\]/.test(value) &&
    (url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)));
}

// Whitelist fields crossing the main/renderer boundary. Legacy model-only rows stay API-only.
export function publicProfile(p: ProfileSummary): ProfileSummary {
  const api = isApiProfile(p);
  const row: ProfileSummary = { id: p.id, cli: p.cli, createdAt: p.createdAt, instanceId: p.instanceId,
    busy: p.busy, activeRunIds: p.activeRunIds, hasBrowserCache: !api && p.hasBrowserCache,
    authType: api ? "api" : "account" };
  if (!api) {
    if (p.accountBinding) {
      const { instanceId, revision } = p.accountBinding;
      row.accountBinding = { instanceId, revision };
    }
    return row;
  }
  if (p.cli !== "codex" && p.cli !== "claude-code") return row;
  if (validModel(p.cli, p.apiModel)) row.apiModel = p.apiModel;
  const a = p.api;
  if (a && a.profile === p.id && (a.cli === undefined || a.cli === p.cli) &&
      validGeneration(a.instanceId) && a.instanceId === p.instanceId && validGeneration(a.revision) &&
      validModel(p.cli, a.model) && typeof a.baseUrl === "string" && publicBase(a.baseUrl)) {
    row.api = { cli: p.cli, profile: p.id, instanceId: a.instanceId, revision: a.revision, model: a.model, baseUrl: a.baseUrl };
  }
  return row;
}

export function publicAuth(auth: ProfileAuthStatus): ProfileAuthStatus {
  const status = (["authenticated", "unauthenticated", "expired", "unknown"] as const).includes(auth.status)
    ? auth.status : "unknown";
  const hint = auth.accountHint;
  return { status, accountHint: typeof hint === "string" && /^[a-z0-9]?\*{3}$/i.test(hint) ? hint : null,
    updatedAt: Number.isSafeInteger(auth.updatedAt) ? auth.updatedAt : null };
}

export function publicInfo(info: NodeInfoResponse): DesktopInfo {
  const { protocolVersion, gatewayVersion, buildId, capabilities, timezone, browser, desktop } = info;
  const result: DesktopInfo = {
    protocolVersion, gatewayVersion, buildId, capabilities, timezone, paired: !!info.clientGrant,
    runners: (info.runners ?? []).map(({ cli, available, version, images, unavailableReason }) =>
      ({ cli, available, version, images, unavailableReason })),
  };
  if (browser?.status === "stopped") result.browser = { status: "stopped" };
  else if (browser?.status === "running") {
    const { status, profileId, width, height, expiresAt } = browser;
    result.browser = { status, profileId, width, height, expiresAt };
  } else if (browser?.status === "starting" || browser?.status === "stopping")
    result.browser = { status: browser.status, profileId: browser.profileId };
  if (desktop) {
    const { installed, ready, status, protocol, listenHost, port } = desktop;
    result.desktop = { installed, ready, status, protocol, listenHost, port };
  }
  return result;
}

export function publicRun({ runId, profileId, cli, startedAt, workspaceMode }: ActiveRunInfo): ActiveRunInfo {
  return { runId, profileId, cli, startedAt, workspaceMode };
}
