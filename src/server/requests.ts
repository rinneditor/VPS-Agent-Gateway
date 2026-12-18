import { BEARER_TOKEN, GatewayError, sanitizeLocalPaths, validateMcpBridgeUrl } from "../security/guard.js";
import { decodeRunImage } from "../security/images.js";
import { AUTHORIZATION_CODE, MAX_OAUTH_URL } from "../security/oauth.js";
import { isCliId, validateProfileId } from "../security/profiles.js";
import { BROWSER_HEIGHT, BROWSER_KEYS, BROWSER_TEXT_LIMIT, BROWSER_WIDTH } from "../sdk/protocol.js";
import type { AccountBinding, BrowserInputRequest, BrowserStartRequest, BrowserStopRequest, BrowserTabRequest, CreateProfileRequest,
  GuardPolicySummary, LoginCallbackRequest, McpBridge, ProfileLoginRequest, ProfileLogoutRequest, RunChatRequest,
  RunImage } from "../sdk/protocol.js";

export function invalidRequest(message: string): GatewayError {
  return new GatewayError(400, "INVALID_REQUEST", message);
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalidRequest("Expected a JSON object.");
  }
  return value as Record<string, unknown>;
}

function requiredText(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw invalidRequest(name + " must be a nonempty string.");
  }
  return value;
}

function option(value: unknown, name: string): string | undefined {
  if (value == null) return;
  const text = requiredText(value, name);
  if (text.length > 256 || /^-/.test(text) || /[\u0000-\u001f\u007f]/.test(text)) {
    throw invalidRequest(name + " contains unsupported characters or is too long.");
  }
  return text;
}

function seconds(value: unknown, name: string, max: number): number | undefined {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw invalidRequest(name + " must be an integer from 1 to " + max + ".");
  }
  return value;
}

export function parseProfileRequest(value: unknown): CreateProfileRequest {
  const { cli } = object(value);
  if (!isCliId(cli)) throw invalidRequest("Choose a supported cli.");
  return { cli };
}

function optionalFlag(body: Record<string, unknown>, name: string): boolean | undefined {
  const value = body[name];
  if (value !== undefined && typeof value !== "boolean") throw invalidRequest(name + " must be a boolean.");
  return value;
}

function parseAccountBinding(input: unknown): AccountBinding {
  const b = object(input);
  if (Object.keys(b).length !== 2 || ![b.instanceId, b.revision].every(v =>
    typeof v === "string" && /^[a-zA-Z0-9_-]{1,96}$/.test(v))) throw invalidRequest("Invalid account binding.");
  return { instanceId: b.instanceId as string, revision: b.revision as string };
}

export function parseLoginRequest(value: unknown): ProfileLoginRequest {
  if (value === undefined) return {};
  const body = object(value);
  if (body.mode === "client-browser") {
    if (Object.keys(body).length !== 2) throw invalidRequest("Expected a bound browser login.");
    return { mode: body.mode, accountBinding: parseAccountBinding(body.accountBinding) };
  }
  if (Object.keys(body).some((key) => key !== "mode" && key !== "clearBrowserCacheOnComplete") ||
      (body.mode !== undefined && body.mode !== "client-proxy" && body.mode !== "remote-browser")) {
    throw invalidRequest("Choose a supported profile login mode.");
  }
  return { mode: body.mode, clearBrowserCacheOnComplete: optionalFlag(body, "clearBrowserCacheOnComplete") };
}

export function parseLogoutRequest(value: unknown): ProfileLogoutRequest {
  if (value === undefined) return {};
  const body = object(value);
  if (Object.keys(body).some((key) => key !== "clearBrowserCache")) throw invalidRequest("Invalid profile logout fields.");
  return { clearBrowserCache: optionalFlag(body, "clearBrowserCache") };
}

export function parseLoginCallbackRequest(value: unknown): LoginCallbackRequest {
  const body = object(value);
  const { callbackUrl, code, state, loginId } = body;
  if (loginId !== undefined) {
    if (typeof loginId !== "string" || !/^[0-9a-f-]{36}$/.test(loginId)) throw invalidRequest("Invalid login ID.");
    const { loginId: _, ...rest } = body;
    return { ...parseLoginCallbackRequest(rest), loginId };
  }
  if (Object.keys(body).some((key) => key !== "callbackUrl" && key !== "code" && key !== "state")) {
    throw invalidRequest("Invalid login callback fields.");
  }
  if (typeof callbackUrl === "string" && callbackUrl.length > 0 && callbackUrl.length <= MAX_OAUTH_URL &&
      code === undefined && state === undefined) return { callbackUrl };
  if (callbackUrl === undefined && typeof code === "string" && AUTHORIZATION_CODE.test(code) &&
      (state === undefined || (typeof state === "string" && state.length > 0 && state.length <= MAX_OAUTH_URL &&
        !/[\u0000-\u001f\u007f]/.test(state)))) return { code, state };
  throw invalidRequest("Send a callback URL or an authorization code with its state.");
}

export function parseBrowserRequest(value: unknown): BrowserStartRequest {
  const body = object(value);
  return {
    profileId: validateProfileId(requiredText(body.profileId, "profileId")),
    idleTimeoutSec: seconds(body.idleTimeoutSec, "idleTimeoutSec", 600),
  };
}

export function parseBrowserStopProfile(value: unknown): string | undefined {
  if (value === undefined) return;
  const { profileId } = object(value);
  return profileId === undefined ? undefined : validateProfileId(requiredText(profileId, "profileId"));
}

export function parseBrowserStopRequest(value: unknown): BrowserStopRequest {
  const profileId = parseBrowserStopProfile(value);
  const clearCache = value === undefined ? undefined : optionalFlag(object(value), "clearCache");
  if (clearCache && !profileId) throw invalidRequest("A profileId is required to clear the browser cache.");
  return { profileId, clearCache };
}

function finiteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw invalidRequest(field + " must be a finite number.");
  return value;
}

function browserPoint(value: Record<string, unknown>) {
  const x = finiteNumber(value.x, "x");
  const y = finiteNumber(value.y, "y");
  if (x < 0 || x > BROWSER_WIDTH || y < 0 || y > BROWSER_HEIGHT) {
    throw invalidRequest("The point must be inside the browser viewport.");
  }
  return { x, y };
}

export function parseBrowserInput(value: unknown): BrowserInputRequest {
  const body = object(value);
  const profileId = validateProfileId(requiredText(body.profileId, "profileId"));
  switch (body.type) {
    case "click": {
      const { button = "left", clickCount = 1 } = body;
      if ((button !== "left" && button !== "right") || (clickCount !== 1 && clickCount !== 2)) {
        throw invalidRequest("Invalid browser click.");
      }
      return { profileId, type: "click", ...browserPoint(body), button, clickCount };
    }
    case "wheel":
      return { profileId, type: "wheel", ...browserPoint(body),
        deltaX: finiteNumber(body.deltaX, "deltaX"), deltaY: finiteNumber(body.deltaY, "deltaY") };
    case "key": {
      const key = BROWSER_KEYS.find((key) => key === body.key);
      if (!key) throw invalidRequest("Unsupported browser key.");
      return { profileId, type: "key", key };
    }
    case "text": {
      const { text, submit } = body;
      if (typeof text !== "string" || text.includes("\0") ||
          text.length > 2 * BROWSER_TEXT_LIMIT || [...text].length > BROWSER_TEXT_LIMIT) {
        throw invalidRequest("Use browser text of at most 512 characters without NUL.");
      }
      if (submit !== undefined && typeof submit !== "boolean") throw invalidRequest("Invalid browser submit flag.");
      return { profileId, type: "text", text, submit };
    }
    case "refresh":
    case "back":
      return { profileId, type: body.type };
    default:
      throw invalidRequest("Unsupported browser input type.");
  }
}

export function parseBrowserTab(value: unknown): BrowserTabRequest {
  const body = object(value);
  const profileId = validateProfileId(requiredText(body.profileId, "profileId"));
  const tabId = requiredText(body.tabId, "tabId");
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(tabId)) throw invalidRequest("Invalid browser tab ID.");
  return { profileId, tabId };
}

export function validateRunId(id: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) throw invalidRequest("Use a valid runId.");
  return id;
}

function parseBridge(value: unknown): McpBridge | undefined {
  if (value == null) return;
  const body = object(value);
  const url = validateMcpBridgeUrl(requiredText(body.url, "mcpBridge.url")).href;
  const token = requiredText(body.token, "mcpBridge.token");
  if (token.length > 4096 || !BEARER_TOKEN.test(token)) throw invalidRequest("Invalid MCP bridge bearer token.");
  const serverName = body.serverName === undefined ? "vag_local" : requiredText(body.serverName, "mcpBridge.serverName");
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(serverName)) throw invalidRequest("Invalid MCP bridge server name.");
  return { url, token, serverName };
}

function parseImages(values: unknown, maxBytes: number): RunImage[] | undefined {
  if (values === undefined) return;
  if (!Array.isArray(values)) throw invalidRequest("images must be an array.");
  return values.map((value: unknown) => {
    const { mediaType, dataBase64 } = object(value);
    if (mediaType !== "image/png" && mediaType !== "image/jpeg" && mediaType !== "image/webp") {
      throw invalidRequest("Images must be PNG, JPEG or WebP.");
    }
    const image = { mediaType, dataBase64: requiredText(dataBase64, "dataBase64") } satisfies RunImage;
    return { mediaType, dataBase64: decodeRunImage(image, maxBytes).toString("base64") };
  });
}

export function parseRunRequest(value: unknown, policy: GuardPolicySummary): RunChatRequest {
  const body = object(value);
  const workspaceMode = body.workspaceMode ?? "local-bridge";
  if (workspaceMode !== "local-bridge" && workspaceMode !== "vps-workspace") {
    throw invalidRequest("Choose a valid workspaceMode.");
  }
  if (workspaceMode === "vps-workspace" && body.mcpBridge != null) {
    throw invalidRequest("mcpBridge is only valid in local-bridge mode.");
  }
  const permissionMode = body.permissionMode;
  const apiBinding = body.apiBinding === undefined ? undefined : object(body.apiBinding);
  if (apiBinding && body.accountBinding !== undefined) throw invalidRequest("Choose one credential source.");
  if (permissionMode !== undefined && permissionMode !== "plan" && permissionMode !== "default" && permissionMode !== "auto") {
    throw invalidRequest("Choose a valid permissionMode.");
  }
  return {
    runId: body.runId === undefined ? undefined : validateRunId(requiredText(body.runId, "runId")),
    profileId: validateProfileId(requiredText(body.profileId, "profileId")),
    ...(body.accountBinding !== undefined ? { accountBinding: parseAccountBinding(body.accountBinding) } : {}),
    ...(apiBinding ? { apiBinding: { instanceId: requiredText(apiBinding.instanceId, "instanceId"),
      revision: requiredText(apiBinding.revision, "revision") } } : {}),
    message: sanitizeLocalPaths(requiredText(body.message, "message"), policy.pathPolicy),
    systemPrompt: body.systemPrompt == null ? undefined
      : sanitizeLocalPaths(requiredText(body.systemPrompt, "systemPrompt"), policy.pathPolicy),
    sessionId: option(body.sessionId, "sessionId"),
    model: option(body.model, "model"),
    effort: option(body.effort, "effort"),
    workspaceMode,
    permissionMode,
    vpsWorkspace: workspaceMode === "vps-workspace" ? requiredText(body.vpsWorkspace, "vpsWorkspace") : undefined,
    mcpBridge: parseBridge(body.mcpBridge),
    images: parseImages(body.images, policy.maxImageBytes),
    timeoutSec: seconds(body.timeoutSec, "timeoutSec", 3600),
  };
}
