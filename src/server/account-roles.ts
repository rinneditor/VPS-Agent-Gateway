import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { CliRunner } from "../runners/common.js";
import type { AccountBinding, ClientScope, LoginCallbackRequest, LoginCallbackSpec, RunnerInfo } from "../sdk/protocol.js";
import { fail, type Grant } from "../security/grants.js";
import { GatewayError } from "../security/guard.js";
import { AUTHORIZATION_CODE, loginAuthorization } from "../security/oauth.js";
import { isMissing, readCodexApi, type Profile } from "../security/profiles.js";

/** A separate isolated account adapter. Paired work never uses the service-token runner. */
export interface AccountHost extends Pick<CliRunner, "run" | "authStatus" | "startLogin"> {
  info: RunnerInfo;
  canRun: boolean;
  canLogin: boolean;
}

export function standardScopes(api: boolean, accounts: Pick<AccountHost, "canRun" | "canLogin"> | undefined,
    native: boolean): ClientScope[] {
  const scopes: ClientScope[] = ["node:read"];
  if (api || accounts?.canRun) scopes.push("runs:use");
  if (api) scopes.push("profiles:api");
  if (accounts?.canLogin) scopes.push("profiles:manage");
  if (native) scopes.push("native:use");
  return scopes;
}

export function accountPermitted(host: AccountHost | undefined, grant: Grant, scope: "runs:use" | "profiles:manage") {
  return host?.info.available === true && host.info.cli === "codex" &&
    (scope === "runs:use" ? host.canRun : host.canLogin) &&
    grant.scopes.includes("node:read") && grant.scopes.includes(scope);
}

export function accountChanged(): never {
  throw new GatewayError(409, "BINDING_CHANGED", "The account changed. Refresh the profile and try again.");
}

export async function accountBinding(profile: Profile): Promise<AccountBinding> {
  if (profile.cli !== "codex" || !profile.instanceId || await readCodexApi(profile)) fail("PAIR_FORBIDDEN");
  const hash = createHash("sha256").update(profile.instanceId);
  try {
    const st = await lstat(join(profile.home, ".codex", "auth.json"), { bigint: true });
    if (!st.isFile() || st.nlink !== 1n) accountChanged();
    hash.update([st.dev, st.ino, st.ctimeNs, st.size].join(":"));
  } catch (e) {
    if (!isMissing(e)) throw e;
    hash.update("signed-out");
  }
  return { instanceId: profile.instanceId, revision: hash.digest("base64url") };
}

export async function checkAccount(profile: Profile, expected?: AccountBinding) {
  const current = await accountBinding(profile);
  if (expected?.instanceId !== current.instanceId || expected.revision !== current.revision) accountChanged();
}

export async function requireAccount(host: AccountHost, profile: Profile, binding: AccountBinding | undefined,
    signal: AbortSignal) {
  await checkAccount(profile, binding);
  const status = await host.authStatus(profile, signal);
  signal.throwIfAborted();
  if (status.status === "unknown") {
    throw new GatewayError(503, "CLI_UNAVAILABLE", "Codex could not verify the selected account.");
  }
  if (status.status !== "authenticated") {
    throw new GatewayError(409, "CLI_AUTH_EXPIRED", "Sign in to the selected account first.");
  }
  await checkAccount(profile, binding);
}

// The URL is supplied by a pinned CLI, never by the client. Re-derive the callback
// before publishing it, and bind its origin, path and state to this one login.
export function directCallback(link: string, spec: LoginCallbackSpec) {
  const auth = loginAuthorization(link);
  const url = URL.parse(link);
  if (!auth?.state || !url || url.origin !== "https://auth.openai.com" || url.pathname !== "/oauth/authorize" ||
      auth.callback.kind !== "loopback" || spec.kind !== "loopback" ||
      spec.port !== auth.callback.port || spec.path !== "/auth/callback" || auth.callback.path !== spec.path ||
      ["code", "access_token", "id_token", "refresh_token"].some(key => url.searchParams.has(key)))
    throw new GatewayError(502, "INVALID_LOGIN_URL", "The official sign-in link could not be verified.");
  const redirect = url.searchParams.get("redirect_uri")!;
  return (input: LoginCallbackRequest) => {
    const actual = input.callbackUrl && URL.parse(input.callbackUrl);
    if (!actual || !input.callbackUrl?.startsWith(redirect + "?") || /[\s\\#\x00-\x1f\x7f]/.test(input.callbackUrl) ||
        ["error", "access_token", "id_token", "refresh_token"].some(key => actual.searchParams.has(key)) ||
        actual.searchParams.getAll("code").length !== 1 || !AUTHORIZATION_CODE.test(actual.searchParams.get("code") ?? "") ||
        actual.searchParams.getAll("state").length !== 1 || actual.searchParams.get("state") !== auth.state)
      throw new GatewayError(400, "INVALID_LOGIN_CALLBACK", "The callback does not match this login.");
  };
}
