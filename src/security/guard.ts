import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { homedir, userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { BRIDGE_PORT_MAX, BRIDGE_PORT_MIN } from "../sdk/protocol.js";
import type { GuardPolicySummary, LocalPathPolicy } from "../sdk/protocol.js";

export { stripImageMetadata } from "./images.js";

export const DEFAULT_GUARD: GuardPolicySummary = {
  loopbackOnly: true,
  maxBodyBytes: 16 * 1024 ** 2,
  maxImageBytes: 5 * 1024 ** 2,
  maxAuthFailures: 5,
  authWindowSec: 60,
  pathPolicy: "sanitize",
  minRunIntervalMs: 500,
  maxConcurrentRuns: 1,
  maxGlobalRuns: 4,
  bridgePortMin: BRIDGE_PORT_MIN,
  bridgePortMax: BRIDGE_PORT_MAX,
};

export class GatewayError extends Error {
  constructor(readonly status: number, readonly code: string, message: string,
              readonly retryAfter?: number) {
    super(message);
  }
}

export function assertLoopbackHost(host: string): void {
  if (host !== "127.0.0.1" && host !== "::1" && host !== "localhost") {
    throw new GatewayError(403, "LOOPBACK_REQUIRED", "The gateway must listen on a loopback address.");
  }
}

export const BEARER_TOKEN = /^[A-Za-z0-9._~+/-]+=*$/;

export class AuthGuard {
  readonly #digest: Buffer;
  readonly #failures = new Map<string, { count: number; until: number }>();

  constructor(token: string, readonly limit = DEFAULT_GUARD.maxAuthFailures,
              readonly windowMs = DEFAULT_GUARD.authWindowSec * 1000,
              readonly now = Date.now) {
    if (!BEARER_TOKEN.test(token)) throw new Error("A valid VAG bearer token is required.");
    this.#digest = createHash("sha256").update(token).digest();
  }

  check<T = never>(header: string | undefined, address: string, lookup?: (digest: Buffer) => T | undefined): T | undefined {
    const now = this.now();
    const candidate = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(header ?? "")?.[1] ?? "";
    const digest = createHash("sha256").update(candidate).digest();
    let record = this.#failures.get(address);
    if (record && record.until <= now) {
      this.#failures.delete(address);
      record = undefined;
    }
    if (record && record.count >= this.limit) {
      this.#rateLimited(record.until - now);
    }
    const valid = timingSafeEqual(this.#digest, digest);
    const grant = valid || !candidate ? undefined : lookup?.(digest);
    if (valid || grant !== undefined) {
      this.#failures.delete(address);
      return grant;
    }

    if (!record) {
      if (this.#failures.size >= 4096) {
        for (const [key, entry] of this.#failures) {
          if (entry.until <= now) this.#failures.delete(key);
        }
        if (this.#failures.size >= 4096) this.#rateLimited(this.windowMs);
      }
      record = { count: 0, until: now + this.windowMs };
      this.#failures.set(address, record);
    }
    if (++record.count >= this.limit) this.#rateLimited(record.until - now);
    throw new GatewayError(401, "UNAUTHORIZED", "A valid bearer token is required.");
  }

  #rateLimited(waitMs: number): never {
    throw new GatewayError(429, "AUTH_RATE_LIMIT", "Too many failed authentication attempts.",
      Math.max(1, Math.ceil(waitMs / 1000)));
  }
}

export function bodyTooLarge(): GatewayError {
  return new GatewayError(413, "BODY_TOO_LARGE", "Request body exceeds the configured limit.");
}

export async function readJsonBody(req: IncomingMessage, limit: number): Promise<unknown> {
  if (Number(req.headers["content-length"]) > limit) throw bodyTooLarge();
  const type = req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type && type !== "application/json") {
    throw new GatewayError(415, "UNSUPPORTED_MEDIA_TYPE", "Use application/json for request bodies.");
  }

  const body = await new Promise<Buffer>((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("close", onClose);
      req.off("error", onClose);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        req.pause();
        cleanup();
        reject(bodyTooLarge());
      } else {
        chunks.push(chunk);
      }
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks, size));
    };
    const onClose = () => {
      cleanup();
      reject(new GatewayError(400, "INCOMPLETE_REQUEST", "Request body ended unexpectedly."));
    };
    req.on("data", onData).once("end", onEnd).once("close", onClose).once("error", onClose);
  });
  if (!body.length) return undefined;
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) as unknown;
  } catch {
    throw new GatewayError(400, "INVALID_JSON", "Request body must contain valid UTF-8 JSON.");
  }
}

export interface ChildEnvOptions {
  home: string;
  timezone?: string;
  user?: string;
  cliDirs?: readonly string[];
}

export function hostCliDirs(home = homedir()): string[] {
  return [join(home, ".local", "bin"), join(home, ".opencode", "bin"),
    join(home, ".npm-global", "bin"), join(home, "bin")];
}

export function buildCleanChildEnv(opts: ChildEnvOptions): NodeJS.ProcessEnv {
  const systemDirs = process.platform === "win32"
    ? [dirname(process.execPath), join(process.env.SystemRoot ?? "C:\\Windows", "System32")]
    : ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"];
  const path = [...systemDirs, ...(opts.cliDirs ?? [])]
    .filter((dir) => isAbsolute(dir) && !dir.includes(delimiter));
  return {
    HOME: opts.home,
    XDG_CONFIG_HOME: join(opts.home, ".config"),
    XDG_DATA_HOME: join(opts.home, ".local", "share"),
    XDG_CACHE_HOME: join(opts.home, ".cache"),
    ...(opts.user ? { USER: opts.user } : {}),
    PATH: [...new Set(path)].join(delimiter),
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    TZ: opts.timezone ?? process.env.VAG_TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    TERM: "xterm-256color",
    NO_COLOR: "1",
    CLAUDE_CONFIG_DIR: join(opts.home, ".claude"),
    CODEX_HOME: join(opts.home, ".codex"),
  };
}

export function validateTimezone(timezone: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    if (!/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(timezone)) throw new RangeError();
    return timezone;
  } catch {
    throw new GatewayError(400, "INVALID_TIMEZONE", "Use a valid IANA time zone.");
  }
}

export function hostUser(): string | undefined {
  try {
    return userInfo().username;
  } catch {
    return undefined;
  }
}

export function validateMcpBridgeUrl(rawUrl: string): URL {
  const invalid = new GatewayError(403, "BRIDGE_URL_FORBIDDEN",
    "MCP bridge URLs must use HTTP on 127.0.0.1 and an explicit port from 19000 to 19999.");
  if (!/^http:\/\/127\.0\.0\.1:[0-9]{5}(?:[/?]|$)/.test(rawUrl) ||
      /[\s\\\u0000-\u001f\u007f#]/.test(rawUrl)) throw invalid;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw invalid;
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password ||
      Number(url.port) < BRIDGE_PORT_MIN || Number(url.port) > BRIDGE_PORT_MAX) throw invalid;
  return url;
}

const LOCAL_PATH = /(["'])(?:[A-Za-z]:[\\/]|\/Users\/)[^\r\n"']*\1|(?<![\w:/.-])[A-Za-z]:(?:\\+(?:[^\\/\r\n"'<>|()[\]{},;*?:]+\\+)*|\/+)[^\s"'<>|()[\]{},;*?:]*|(?<![\w/:.-])\/Users\/[^/\s"'<>|()[\]{},;]+(?:\/[^\s"'<>|()[\]{},;]+)*/g;

export function sanitizeLocalPaths(text: string, mode: LocalPathPolicy = "sanitize"): string {
  return text.replace(LOCAL_PATH, (match, quote: string | undefined) => {
    if (mode === "reject") {
      throw new GatewayError(403, "LOCAL_PATH_FORBIDDEN", "Text contains a local absolute path.");
    }
    return quote ? quote + "/workspace/[redacted]" + quote : "/workspace/[redacted]";
  });
}

export function redactSecrets(text: string): string {
  return text
    .replace(/\bBearer\s+[^\s"'<>;,]+/gi, "Bearer [redacted]")
    .replace(/(\bcode=)[^\s&#"'<>;,]+/gi, "$1[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]+/gi, "[redacted]")
    .replace(/(?<![A-Za-z0-9_+/=-])[A-Za-z0-9_+/-]{24,}={0,2}(?![A-Za-z0-9_+/=-])/g, "[redacted]");
}

interface Activity { login: boolean; runs: number; lastRun?: number }

export class ProfileConcurrencyGuard {
  readonly #activities = new Map<string, Activity>();
  #runs = 0;
  #lastSweep = -Infinity;

  constructor(readonly policy = DEFAULT_GUARD, readonly now = Date.now) {}

  enter(id: string, kind: "run" | "login"): () => void {
    const now = this.now();
    const interval = this.policy.minRunIntervalMs;
    if (now >= this.#lastSweep + Math.max(1, interval)) {
      this.#lastSweep = now;
      for (const [key, activity] of this.#activities) {
        if (!activity.login && !activity.runs && (activity.lastRun ?? -Infinity) + interval <= now) {
          this.#activities.delete(key);
        }
      }
    }

    const activity = this.#activities.get(id) ?? { login: false, runs: 0 };
    if (activity.login || (kind === "login" && activity.runs) ||
        (kind === "run" && activity.runs >= this.policy.maxConcurrentRuns)) {
      throw new GatewayError(409, "PROFILE_BUSY", "This profile already has an incompatible operation.");
    }
    if (kind === "run") {
      if (this.#runs >= this.policy.maxGlobalRuns) {
        throw new GatewayError(429, "GLOBAL_RUN_LIMIT", "The gateway has reached its run limit.", 1);
      }
      const wait = (activity.lastRun ?? -Infinity) + interval - now;
      if (wait > 0) throw new GatewayError(429, "RUN_RATE_LIMIT", "Wait before starting the next run.",
        Math.max(1, Math.ceil(wait / 1000)));
      activity.lastRun = now;
      activity.runs++;
      this.#runs++;
    } else {
      activity.login = true;
    }
    this.#activities.set(id, activity);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (kind === "login") {
        activity.login = false;
      } else {
        activity.runs--;
        this.#runs--;
      }
      if (!activity.login && !activity.runs && (activity.lastRun ?? -Infinity) + interval <= this.now()) {
        this.#activities.delete(id);
      }
    };
  }

  forget(id: string): void {
    this.#activities.delete(id);
  }
}
