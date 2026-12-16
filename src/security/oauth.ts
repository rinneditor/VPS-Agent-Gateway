import { get } from "node:http";
import { GatewayError } from "./guard.js";
import type { LoginCallbackRequest, LoginCallbackSpec } from "../sdk/protocol.js";
import { signalWithTimeout } from "../runners/process.js";

export const MAX_OAUTH_URL = 8192;
export const AUTHORIZATION_CODE = /^[A-Za-z0-9._~+/=-]{1,512}$/;
export type LoginCallbackHandler = (input: LoginCallbackRequest) => Promise<void>;

interface Authorization {
  callback: LoginCallbackSpec;
  state?: string;
}

function exactUrl(value: string): URL | undefined {
  if (value.length > MAX_OAUTH_URL || /[\s\u0000-\u001f\u007f\\#]/.test(value)) return;
  const parts = /^https?:\/\/([^/?#]+)(\/[^?]*)?(?:\?.*)?$/.exec(value);
  if (!parts || parts[1]?.includes("@")) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password && url.pathname === (parts[2] ?? "/")) return url;
  } catch { /* Return an invalid URL without exposing its contents. */ }
}

function loopbackPort(text: string): number | undefined {
  const match = /^http:\/\/(?:localhost|127\.0\.0\.1):([1-9]\d{3,4})(?=[/?]|$)/.exec(text);
  if (!match) return;
  const port = Number(match[1]);
  if (port >= 1024 && port <= 65535 && port !== 8000 && port !== 9222) return port;
}

export function loginAuthorization(text: string): Authorization | undefined {
  const url = exactUrl(text);
  if (url?.protocol !== "https:") return;
  // Some provider authorization links use a literal boolean code switch.
  const switches = url.searchParams.getAll("code");
  if (switches.length > 1 || (switches.length === 1 && switches[0] !== "true")) return;
  const redirects = url.searchParams.getAll("redirect_uri");
  const states = url.searchParams.getAll("state");
  if (redirects.length !== 1 || states.length > 1 || states[0] === "") return;
  const destination = exactUrl(redirects[0]!);
  if (!destination || redirects[0]!.includes("?")) return;
  if (destination.protocol === "https:") return {
    callback: { kind: "code", redirectOrigin: destination.origin, redirectPath: destination.pathname }, state: states[0],
  };
  const port = loopbackPort(redirects[0]!);
  if (port !== undefined) return {
    callback: { kind: "loopback", port, path: destination.pathname }, state: states[0],
  };
}

export function loginNotActive(): GatewayError {
  return new GatewayError(409, "LOGIN_NOT_ACTIVE", "No client-proxy login is waiting for a callback for this profile.");
}

function invalidCallback(): GatewayError {
  return new GatewayError(400, "INVALID_LOGIN_CALLBACK", "The callback does not match the active authorization request.");
}

export function createLoginCallback(
  { callback, state }: Authorization, signal: AbortSignal,
  writeCode: (code: string) => Promise<void>,
  active: () => boolean,
): LoginCallbackHandler {
  let submitted = false;
  return async (input) => {
    if (submitted) throw new GatewayError(409, "LOGIN_CALLBACK_USED", "This login callback has already been submitted.");
    if (signal.aborted || !active()) throw loginNotActive();
    const url = input.callbackUrl === undefined ? undefined : exactUrl(input.callbackUrl);
    if (input.callbackUrl !== undefined && !url) throw invalidCallback();
    const queryStates = url?.searchParams.getAll("state") ?? [];
    const returnedState = url ? queryStates[0] : input.state;
    if (queryStates.length > 1 || (state !== undefined && returnedState !== state)) throw invalidCallback();

    let deliver: () => Promise<void>;
    if (callback.kind === "loopback") {
      if (!url || loopbackPort(input.callbackUrl!) !== callback.port || url.pathname !== callback.path) {
        throw invalidCallback();
      }
      const path = callback.path + url.search;
      deliver = () => new Promise<void>((resolve, reject) => {
        // A dedicated direct request ignores proxy environment settings and stops at any redirect.
        const req = get({ hostname: "127.0.0.1", port: callback.port, path, agent: false,
          signal: signalWithTimeout(signal, 5000) }, (response) => {
          const status = response.statusCode ?? 500;
          response.destroy();
          if (status >= 200 && status < 400) resolve();
          else reject(new Error("The CLI rejected the callback."));
        });
        req.once("error", reject);
      });
    } else {
      if (url && (url.origin !== callback.redirectOrigin || url.pathname !== callback.redirectPath)) throw invalidCallback();
      const codes = url?.searchParams.getAll("code") ?? [];
      const code = url ? codes[0] : input.code;
      if (codes.length > 1 || !code || !AUTHORIZATION_CODE.test(code)) throw invalidCallback();
      deliver = () => writeCode(code);
    }

    // Once I/O begins the recipient may already have received the credential.
    submitted = true;
    try { await deliver(); }
    catch {
      throw new GatewayError(502, "LOGIN_CALLBACK_FAILED", "The authorization callback could not be delivered. Start a new login.");
    }
  };
}
