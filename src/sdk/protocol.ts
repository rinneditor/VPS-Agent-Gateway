export const PROTOCOL_VERSION = "1.0";
export const BRIDGE_PORT_MIN = 19000;
export const BRIDGE_PORT_MAX = 19999;
export const BROWSER_WIDTH = 800;
export const BROWSER_HEIGHT = 680;
export const BROWSER_TEXT_LIMIT = 512;
export const RDP_PORT = 3389;
export const BROWSER_KEYS = ["Enter", "Backspace", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft",
  "ArrowRight", "SelectAll"] as const;

export const CLI_IDS = ["claude-code", "codex", "antigravity"] as const;
export type CliId = typeof CLI_IDS[number];
export const API_CLI_IDS = ["codex", "claude-code"] as const;
export type ApiCli = typeof API_CLI_IDS[number];
export type WorkspaceMode = "local-bridge" | "vps-workspace";
export type PermissionMode = "plan" | "default" | "auto";
export type LocalPathPolicy = "sanitize" | "reject";
export type ImageMediaType = "image/png" | "image/jpeg" | "image/webp";

export interface RunnerInfo {
  unavailableReason?: "not-found" | "probe-failed";
  cli: CliId;
  available: boolean;
  version: string | null;
  images: boolean;
}

export type BrowserStatus =
  | { status: "stopped" }
  | { status: "starting" | "stopping"; profileId: string }
  | BrowserStartResponse;

export type DesktopReadinessStatus = "unconfigured" | "stopped" | "degraded" | "ready";

export interface DesktopStatus {
  installed: boolean;
  ready: boolean;
  status: DesktopReadinessStatus;
  protocol: "rdp";
  listenHost: "127.0.0.1";
  port: number;
  username?: string;
  certificateFingerprint?: string;
  detail?: string;
}

export interface GuardPolicySummary {
  loopbackOnly: true;
  maxBodyBytes: number;
  maxImageBytes: number;
  maxAuthFailures: number;
  authWindowSec: number;
  pathPolicy: LocalPathPolicy;
  minRunIntervalMs: number;
  maxConcurrentRuns: number;
  maxGlobalRuns: number;
  bridgePortMin: number;
  bridgePortMax: number;
}

export interface NodeInfoResponse {
  nodeId?: string;
  clientGrant?: ClientGrant;
  protocolVersion: typeof PROTOCOL_VERSION;
  gatewayVersion: string;
  buildId?: string;
  capabilities?: string[];
  timezone: string;
  runners: RunnerInfo[];
  profiles: string[];
  browser: BrowserStatus;
  desktop?: DesktopStatus;
  guard: GuardPolicySummary;
}

export interface CodexApi { baseUrl: string; apiKey: string; model: string }
/** Only public configuration travels back to a client. */
export interface ApiSlot {
  cli: ApiCli;
  profile: string;
  instanceId: string;
  revision: string;
  baseUrl: string;
  model: string;
}
export const CODEX_DEFAULT_API = "https://api.openai.com/v1";
export type CodexApiDraft = Partial<CodexApi> &
  Partial<Pick<ApiSlot, "cli" | "profile" | "instanceId" | "revision">>;
export type CodexApiAction = "models" | "test" | "create" | "update";
export interface CodexApiResult { models: string[]; slot?: ApiSlot }
export interface CreateProfileRequest { cli: CliId }
export interface ProfileRecord {
  instanceId?: string;
  id: string;
  cli: CliId;
  createdAt: number;
}
export interface ProfileSummary extends ProfileRecord {
  /** Older gateways omit this discriminator. Fall back to api or apiModel. */
  authType?: "account" | "api";
  /** Opaque credential generation, including an initial, not-yet-signed-in slot. */
  accountBinding?: AccountBinding;
  api?: ApiSlot;
  apiModel?: string;
  busy: boolean;
  activeRunIds: string[];
  hasBrowserCache: boolean;
}
export interface ListProfilesResponse { profiles: ProfileSummary[] }
export interface ListApiRolesResponse { slots: ApiSlot[] }
export interface ProfileLogoutRequest { clearBrowserCache?: boolean }
export interface ProfileLogoutResponse {
  status: "logged_out";
  profileId: string;
  clearedBrowserCache: boolean;
}
export interface ProfileAuthStatus {
  status: "authenticated" | "unauthenticated" | "expired" | "unknown";
  accountHint?: string | null;
  updatedAt?: number | null;
  detail?: string | null;
}
export interface DeleteProfileResponse { status: "deleted"; profileId: string }

export interface BrowserStartRequest { profileId: string; idleTimeoutSec?: number }
export interface BrowserStartResponse {
  status: "running";
  profileId: string;
  width: number;
  height: number;
  expiresAt: number;
}
export interface BrowserStopResponse { status: "stopped" }
export interface BrowserStopRequest { profileId?: string; clearCache?: boolean }
export interface BrowserClipboardResponse { text: string }

export interface BrowserTab { id: string; title: string; origin: string; active: boolean }
export type BrowserStreamEvent =
  | { type: "tabs"; tabs: BrowserTab[] }
  | { type: "frame"; tabId: string; seq: number; width: number; height: number; format: "jpeg"; dataBase64: string }
  | { type: "closed"; reason: string };

export type BrowserKey = typeof BROWSER_KEYS[number];
export type BrowserInputRequest = { profileId: string } & (
  | { type: "click"; x: number; y: number; button?: "left" | "right"; clickCount?: 1 | 2 }
  | { type: "wheel"; x: number; y: number; deltaX: number; deltaY: number }
  | { type: "key"; key: BrowserKey }
  | { type: "text"; text: string; submit?: boolean }
  | { type: "refresh" | "back" }
);
export interface BrowserTabRequest { profileId: string; tabId: string }

export type AccountBinding = Pick<ApiSlot, "instanceId" | "revision">;
export type LoginMode = "client-proxy" | "remote-browser" | "client-browser";
export interface ProfileLoginRequest { mode?: LoginMode; clearBrowserCacheOnComplete?: boolean; accountBinding?: AccountBinding }
export type LoginCallbackSpec =
  | { kind: "loopback"; port: number; path: string }
  | { kind: "code"; redirectOrigin: string; redirectPath: string };
export interface LoginCallbackRequest { callbackUrl?: string; code?: string; state?: string; loginId?: string }
export interface LoginCallbackResponse { ok: true }

export type LoginStreamEvent =
  | { type: "waiting"; profileId: string }
  | { type: "browser_opened"; profileId: string }
  | { type: "auth_url"; profileId: string; url: string; callback: LoginCallbackSpec; loginId?: string }
  | { type: "succeeded"; profileId: string; auth: ProfileAuthStatus }
  | { type: "failed"; profileId: string; code: string; message: string }
  | { type: "aborted"; profileId: string; reason: string };

export interface RunImage { mediaType: ImageMediaType; dataBase64: string }
export interface McpBridge { url: string; token: string; serverName?: string }
export interface RunChatRequest {
  accountBinding?: AccountBinding;
  apiBinding?: Pick<ApiSlot, "instanceId" | "revision">;
  runId?: string;
  profileId: string;
  sessionId?: string | null;
  message: string;
  systemPrompt?: string | null;
  model?: string | null;
  effort?: string | null;
  images?: RunImage[];
  workspaceMode?: WorkspaceMode;
  permissionMode?: PermissionMode;
  vpsWorkspace?: string | null;
  mcpBridge?: McpBridge | null;
  timeoutSec?: number;
}

export interface ActiveRunInfo {
  runId: string;
  profileId: string;
  cli: CliId;
  startedAt: number;
  workspaceMode: WorkspaceMode;
}
export interface ListRunsResponse { runs: ActiveRunInfo[] }

export type RunStreamEvent =
  | { type: "started"; runId: string; sessionId?: string; cli: CliId }
  | { type: "thinking"; delta: string }
  | { type: "text_delta"; delta: string }
  | { type: "tool_call"; callId: string; name: string; input: unknown }
  | { type: "tool_result"; callId: string; output: unknown; isError?: boolean }
  | { type: "usage"; inputTokens: number; outputTokens: number; cacheReadTokens?: number }
  | { type: "completed"; runId: string; sessionId?: string; exitCode: number }
  | { type: "aborted"; runId: string; reason: string }
  | { type: "error"; code: string; message: string };

export interface RunCancelResponse { status: "cancelling"; runId: string }
export interface WorkspacesResponse { workspaces: string[] }
export interface ErrorResponse { error: { code: string; message: string } }
export const CLIENT_SCOPES = ["node:read", "runs:use", "profiles:manage", "native:use", "profiles:api"] as const;
export type ClientScope = typeof CLIENT_SCOPES[number];
export interface PairRequest {
  version: 1; requestId: string; clientId: string; label: string; scopes: ClientScope[]; expectedNodeId?: string;
}
export interface Activation { requestId: string; nodeId: string; grantId: string }
export interface ClientGrant { grantId: string; scopes: ClientScope[]; expiresAt: number }
export interface PairResponse extends Activation, ClientGrant {
  version: 1; clientId: string; token: string; activateBy: number;
}
export interface PairFailure { version: 1; requestId: string; error: { code: string; retryAfterSec?: number } }
export interface ActiveGrant extends ClientGrant { nodeId: string; state: "active" }
export interface RevokedGrant { grantId: string; state: "revoked" }
export const PAIR_COMMAND = "node ~/.vag/bin/vag.mjs client pair --stdio";
export const PAIR_LIMIT = 8192;
export const pairId = (id: unknown): id is string => typeof id === "string" && /^[a-zA-Z0-9_-]{16,96}$/.test(id);
export function validPairRequest(input: unknown): input is PairRequest {
  const r = input as PairRequest;
  return !!r && r.version === 1 && pairId(r.requestId) && pairId(r.clientId) &&
    (r.expectedNodeId === undefined || pairId(r.expectedNodeId)) &&
    typeof r.label === "string" && !!r.label.trim() && r.label.length <= 80 && !/[\x00-\x1f\x7f]/.test(r.label) &&
    Array.isArray(r.scopes) && r.scopes.length > 0 && r.scopes.every(s => CLIENT_SCOPES.includes(s)) &&
    new Set(r.scopes).size === r.scopes.length &&
    Object.keys(r).every(k => ["version", "requestId", "clientId", "label", "scopes", "expectedNodeId"].includes(k));
}

export const NATIVE_CHANNEL = "vag-native-v1";
export const supportedNativeVersion = (cli: "codex" | "claude-code", version: string) =>
  cli === "codex" ? version === "0.178.0" || version === "0.177.4" : cli === "claude-code" && version === "2.1.351";
export type NativePart = "role" | "executor";
export type NativeVendor = { cli: "codex"; transport: "codex-exec-ws" } |
  { cli: "claude-code"; transport: "claude-mcp-stdio" };
export type NativeCapability = NativeVendor & {
  remotePart: NativePart; cliVersion: string; available: boolean; reason?: string;
  permissions: PermissionMode[]; features: string[];
};
export interface NativeCapabilities { version: 1; nodeId: string; bootId: string; adapters: NativeCapability[] }
export interface NativeIdentity { nodeId: string; bootId: string; runId: string; bindingId: string }
export type NativeCreate = NativeIdentity & { version: 1; permissionMode: PermissionMode; timeoutSec: number } & (
  (NativeVendor & { remotePart: "role"; profileId: string; profileInstanceId: string; workspaceKey: string;
    accountRevision?: string; apiRevision?: string; workspaceRootDigest?: string }) |
  ({ remotePart: "executor"; vpsWorkspace: string; expectedWorkspaceKey?: string } &
    ({ cli: "codex"; transport: "codex-exec-ws"; execAuthDigest: string } |
     { cli: "claude-code"; transport: "claude-mcp-stdio" })));
export type NativeStart = { message: string; model?: string; effort?: string; systemPrompt?: string;
  execAuth?: string } | Record<string, never>;
export type NativeReply = { requestId: string } & ({ decision: "approve" | "deny" } | { answers: string[] });
export type NativeState = "prepared" | "attached" | "starting" | "ready" | "running" | "closing" |
  "cancelling" | "completed" | "released" | "aborted" | "failed" | "unknown";
export interface NativeLease extends NativeIdentity {
  cleanupConfirmed?: boolean;
  leaseId: string; state: NativeState; expiresAt: number; lastSeq: number; reason?: string; workspaceKey: string;
}
export type NativeInteraction = { type: "approval" | "question"; requestId: string; bindingId: string;
  preview: string; options: string[]; expiresAt: number };
export type NativeEvent = { runId: string; leaseId: string; seq: number } & (
  | (NativeVendor & { type: "ready"; bindingId: string; workspaceKey: string; remotePart: NativePart;
      permissionMode: PermissionMode; features: string[] })
  | NativeInteraction
  | Exclude<RunStreamEvent, { type: "completed" | "aborted" | "error" }>
  | { type: "completed" | "released" | "aborted" | "failed" | "unknown"; reason?: string });

export type PairBinding = Pick<PairResponse, "nodeId" | "clientId" | "requestId" | "grantId">;
export type PairCommitState = "committed" | "rolled-back" | "unknown";
export type PairRecovery =
  | { phase: "staged" | "committing" | "committed" }
  | { phase: "revoking" | "revoked"; reason: "PAIR_STORAGE" | "PAIR_FORBIDDEN" | "PAIR_CANCELLED" | "PAIR_NODE_CHANGED" };
