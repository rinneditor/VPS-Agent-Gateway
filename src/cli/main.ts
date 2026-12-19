import { clientCommand } from "../security/control.js";
import { isolatedCodexHost, probeCodexRuntime } from "../runners/isolated-codex.js";
import { isolatedAccounts } from "../runners/isolated-account.js";
import { isolatedNativeCodex } from "../runners/isolated-native.js";
import { claudeRunner } from "../runners/claude-code.js";
import type { ApiHosts } from "../server/api-roles.js";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { doctor } from "./doctor.js";
import { probeDesktopStatus } from "../desktop/probe.js";
import { setupDesktop } from "../desktop/setup.js";
import type { DesktopStatus } from "../sdk/protocol.js";
import { assertLoopbackHost, BEARER_TOKEN, DEFAULT_GUARD, GatewayError, hostCliDirs, redactSecrets } from "../security/guard.js";
import { DEFAULT_PORT, startGateway } from "../server/server.js";
import { rotateToken } from "./token.js";
import { claudeApiBase } from "../security/claude-api.js";
import { apiBase } from "../security/codex-api.js";

const HELP = [
  "Usage",
  "  vag serve [--host 127.0.0.1] [--port 8000] [--home ~/.vag] [--tz <IANA>] [--token-file <path>]",
  "  vag client pair --stdio | list | revoke <grantId> | revoke-all",
  "  vag doctor [--home ~/.vag]",
  "  vag token rotate [--home ~/.vag] [--env-file <path>]",
  "  vag desktop status [--json]",
  "  vag desktop setup [--home ~/.vag] [--force-xsession] [--no-compositor-disable] [--non-interactive]",
  "",
  "serve reads its bearer token from VAG_TOKEN or --token-file.",
  "VAG_HOME and VAG_TZ override the default data directory and time zone.",
].join("\n");
const common = { home: { type: "string" }, help: { type: "boolean", short: "h" } } as const;
const serveOptions = {
  ...common, host: { type: "string" }, port: { type: "string" },
  tz: { type: "string" }, "token-file": { type: "string" },
} as const;

function readGuardNumber(key: string, fallback: number): number {
  const value = process.env[key];
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new GatewayError(400, "INVALID_GUARD", "Use an integer for " + key + ".");
  }
  return Number(value);
}

function printDesktopStatus(status: DesktopStatus): void {
  const details = ["RDP " + status.status, status.listenHost + ":" + status.port, status.detail,
    status.certificateFingerprint && "SHA-256 " + status.certificateFingerprint];
  process.stdout.write(details.filter(Boolean).join("\n") + "\n");
}

async function desktop(args: string[]): Promise<void> {
  const [operation, ...rest] = args;
  if (operation === "status") {
    const { values } = parseArgs({ args: rest, options: { help: common.help, json: { type: "boolean" } } });
    if (values.help) { process.stdout.write(HELP + "\n"); return; }
    const status = await probeDesktopStatus();
    if (values.json) process.stdout.write(JSON.stringify(status) + "\n");
    else printDesktopStatus(status);
    return;
  }
  if (operation === "setup") {
    const { values } = parseArgs({ args: rest, options: { ...common, "force-xsession": { type: "boolean" },
      "no-compositor-disable": { type: "boolean" }, "non-interactive": { type: "boolean" } } });
    if (values.help) { process.stdout.write(HELP + "\n"); return; }
    printDesktopStatus(await setupDesktop({ vagHome: values.home, forceXsession: values["force-xsession"],
      noCompositorDisable: values["no-compositor-disable"], nonInteractive: values["non-interactive"],
      report: (line) => process.stdout.write(line + "\n") }));
    return;
  }
  if (operation === "--help" || operation === "-h") { process.stdout.write(HELP + "\n"); return; }
  throw new GatewayError(400, "USAGE", "Use vag desktop status or vag desktop setup. See vag --help.");
}

async function main(args: string[]): Promise<void> {
  const [command, ...rest] = args;
  if (!command || command === "--help" || command === "-h") {
    process.stdout.write(HELP + "\n");
    return;
  }
  if (Number(process.versions.node.split(".")[0]) < 22) {
    throw new GatewayError(400, "NODE_VERSION", "Node.js 22 or later is required.");
  }
  if (command === "client") return clientCommand(rest);
  if (command === "desktop") { await desktop(rest); return; }
  if (command === "doctor") {
    const { values } = parseArgs({ args: rest, options: common });
    if (values.help) { process.stdout.write(HELP + "\n"); return; }
    const checks = await doctor(resolve(values.home ?? process.env.VAG_HOME ?? join(homedir(), ".vag")));
    for (const check of checks) process.stdout.write(redactSecrets([check.status, check.check, check.detail].join("\t")) + "\n");
    if (checks.some((check) => check.status === "FAIL")) process.exitCode = 1;
    return;
  }
  if (command === "token") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true,
      options: { ...common, "env-file": { type: "string" } } });
    if (values.help) { process.stdout.write(HELP + "\n"); return; }
    if (positionals.length !== 1 || positionals[0] !== "rotate") {
      throw new GatewayError(400, "USAGE", "Use vag token rotate. See vag --help.");
    }
    const home = values.home ?? process.env.VAG_HOME ?? join(homedir(), ".vag");
    await rotateToken(values["env-file"] ?? join(home, "env"));
    process.stdout.write("Rotated VAG_TOKEN. Restart vag.service to apply.\n");
    return;
  }
  if (command !== "serve") throw new GatewayError(400, "USAGE", "Unknown VAG command. See vag --help.");
  const { values } = parseArgs({ args: rest, options: serveOptions });
  if (values.help) { process.stdout.write(HELP + "\n"); return; }
  assertLoopbackHost(values.host ?? "127.0.0.1");
  const port = values.port === undefined ? DEFAULT_PORT : /^\d+$/.test(values.port) ? Number(values.port) : NaN;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new GatewayError(400, "PORT", "Use a port from 0 to 65535.");
  }
  let token = process.env.VAG_TOKEN;
  if (values["token-file"] !== undefined) {
    try { token = (await readFile(values["token-file"], "utf8")).trim(); }
    catch { throw new GatewayError(400, "TOKEN_FILE", "Could not read the bearer token file."); }
  }
  if (!token || !BEARER_TOKEN.test(token)) {
    throw new GatewayError(400, "TOKEN_REQUIRED", "Set a bearer token in VAG_TOKEN or --token-file.");
  }
  const pathPolicy = process.env.VAG_LOCAL_PATH_POLICY ?? DEFAULT_GUARD.pathPolicy;
  if (pathPolicy !== "sanitize" && pathPolicy !== "reject") {
    throw new GatewayError(400, "INVALID_GUARD", "VAG_LOCAL_PATH_POLICY must be sanitize or reject.");
  }
  if (process.platform !== "win32") process.umask(0o077);
  const names = (value?: string) => value?.split(",").map(s => s.trim()).filter(Boolean);
  const targets = names(process.env.VAG_CLIENT_CODEX_API_URLS);
  const claudeTargets = names(process.env.VAG_CLIENT_CLAUDE_API_URLS);
  const workspaces = names(process.env.VAG_CLIENT_WORKSPACES);
  const profiles = names(process.env.VAG_CLIENT_PROFILES);
  const binary = process.env.VAG_CLIENT_CODEX_BIN;
  const pairing = process.platform === "linux" && process.env.VAG_CLIENT_PAIRING !== "off";
  const accountRoles = pairing && process.env.VAG_CLIENT_ACCOUNT_ROLES === "on" && !!profiles?.length;
  const native = pairing && process.env.VAG_CLIENT_CODEX_NATIVE === "on";
  const runtime = pairing && binary && (targets?.length || accountRoles || native)
    ? await probeCodexRuntime(binary).catch(() => undefined) : undefined;
  if (accountRoles && !runtime) process.stderr.write("Paired accounts disabled. Check Codex and isolation.\n");
  let apiHost;
  if (pairing && targets?.length) {
    try {
      if (!runtime || (!workspaces?.length && !native)) throw new Error();
      apiHost = isolatedCodexHost(runtime, targets);
    } catch {
      process.stderr.write("Paired API roles disabled. Check the Codex binary, isolation and allowed resources.\n");
    }
  }
  const apiHosts: ApiHosts = { ...(apiHost ? { codex: apiHost } : {}) };
  if (pairing && claudeTargets?.length) {
    const opts = { ...hostCliDirs(), probeHome: resolve(values.home ?? process.env.VAG_HOME ?? join(homedir(), ".vag")) };
    const runner = claudeRunner(opts);
    const info = await runner.detect();
    if (info.available) apiHosts["claude-code"] = { cli: "claude-code", bases: new Set(claudeTargets.map(claudeApiBase)), info, run: runner.run };
    else process.stderr.write("Paired Claude API roles disabled. Check the Claude Code binary.\n");
  }
  const nativeHost = native && runtime ? await isolatedNativeCodex(runtime, accountRoles || !!apiHost,
    !!workspaces?.length).catch(() => undefined) : undefined;
  if (native && !nativeHost) process.stderr.write("Native channels disabled. Check Codex, isolation and handshake.\n");
  const accountHost = accountRoles && runtime
    ? await isolatedAccounts(runtime, !!workspaces?.length || !!nativeHost) : undefined;
  if (accountHost && !accountHost.canLogin)
    process.stderr.write("Paired browser login disabled. Check the isolated login PTY and network mounts.\n");
  const gateway = await startGateway({
    nativeHost, apiHost: workspaces?.length || nativeHost ? apiHost : undefined, apiHosts,
    // Desktop uses the service connection. Configured targets apply even without a paired runner.
    apiBases: {
      codex: targets && new Set(targets.map(apiBase)),
      "claude-code": claudeTargets && new Set(claudeTargets.map(claudeApiBase)),
    },
    pairing,
    visibleProfiles: profiles,
    visibleWorkspaces: workspaces,
    accountHost,
    token, host: values.host, port, home: values.home, timezone: values.tz,
    guard: {
      pathPolicy,
      maxConcurrentRuns: readGuardNumber("VAG_MAX_CONCURRENT_RUNS", DEFAULT_GUARD.maxConcurrentRuns),
      maxGlobalRuns: readGuardNumber("VAG_MAX_GLOBAL_RUNS", DEFAULT_GUARD.maxGlobalRuns),
      minRunIntervalMs: readGuardNumber("VAG_MIN_RUN_INTERVAL_MS", DEFAULT_GUARD.minRunIntervalMs),
    },
    log: (line) => process.stderr.write(line + "\n") });
  const host = gateway.address.family === "IPv6" ? "[" + gateway.address.address + "]" : gateway.address.address;
  process.stdout.write("VAG listening on http://" + host + ":" + gateway.address.port + "\n");
  const stop = () => {
    void gateway.close().catch(() => {
      process.stderr.write("VAG could not stop cleanly.\n");
      process.exitCode = 1;
    });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const message = error instanceof GatewayError ? error.message
    : code === "EADDRINUSE" ? "The requested gateway port is already in use."
    : code?.startsWith("ERR_PARSE_ARGS") ? "Invalid arguments. See vag --help."
    : "VAG could not complete the command.";
  process.stderr.write(redactSecrets(message) + "\n");
  process.exitCode = 1;
});
