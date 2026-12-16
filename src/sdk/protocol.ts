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
export type WorkspaceMode = "local-bridge" | "vps-workspace";
export type PermissionMode = "plan" | "default" | "auto";
export type LocalPathPolicy = "sanitize" | "reject";
export type ImageMediaType = "image/png" | "image/jpeg" | "image/webp";

export interface RunnerInfo {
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
export interface CreateProfileRequest { cli: CliId }
export interface ProfileRecord {
  instanceId?: string;
  id: string;
  cli: CliId;
  createdAt: number;
}
export interface ProfileSummary extends ProfileRecord {
  apiModel?: string;
  busy: boolean;
  activeRunIds: string[];
  hasBrowserCache: boolean;
}
export interface ListProfilesResponse { profiles: ProfileSummary[] }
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

export type LoginMode = "client-proxy" | "remote-browser";
export interface ProfileLoginRequest { mode?: LoginMode; clearBrowserCacheOnComplete?: boolean }
export type LoginCallbackSpec =
  | { kind: "loopback"; port: number; path: string }
  | { kind: "code"; redirectOrigin: string; redirectPath: string };
export interface LoginCallbackRequest { callbackUrl?: string; code?: string; state?: string }
export interface LoginCallbackResponse { ok: true }

export type LoginStreamEvent =
  | { type: "waiting"; profileId: string }
  | { type: "browser_opened"; profileId: string }
  | { type: "auth_url"; profileId: string; url: string; callback: LoginCallbackSpec }
  | { type: "succeeded"; profileId: string; auth: ProfileAuthStatus }
  | { type: "failed"; profileId: string; code: string; message: string }
  | { type: "aborted"; profileId: string; reason: string };

export interface RunImage { mediaType: ImageMediaType; dataBase64: string }
export interface McpBridge { url: string; token: string; serverName?: string }
export interface RunChatRequest {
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
