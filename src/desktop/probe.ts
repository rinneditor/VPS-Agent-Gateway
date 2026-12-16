import { probeRdpTlsFingerprint } from "../sdk/rdp.js";
export { probeRdpTlsFingerprint } from "../sdk/rdp.js";
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { signalWithTimeout } from "../runners/process.js";
import { RDP_PORT } from "../sdk/protocol.js";
import type { DesktopReadinessStatus, DesktopStatus } from "../sdk/protocol.js";
import { hostUser } from "../security/guard.js";
import { isMissing } from "../security/profiles.js";
import { readIni } from "./ini.js";

export const RDP_HOST = "127.0.0.1";
export const XRDP_PORT_SETTING = `tcp://${RDP_HOST}:${RDP_PORT}`;
export const XRDP_INI = "/etc/xrdp/xrdp.ini";
export const SESMAN_INI = "/etc/xrdp/sesman.ini";
export const RDP_DISPLAY_OFFSET = 20;
const PROBE_TIMEOUT_MS = 1500;
const XRDP_BIN = "/usr/sbin/xrdp";
const TCP_PORT_HEX = RDP_PORT.toString(16).toUpperCase().padStart(4, "0");
const exec = promisify(execFile);
const systemEnv = { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" };

export function parseXrdpIni(ini: string) {
  const read = readIni(ini);
  return {
    loopbackOnly: read("Globals", "port") === XRDP_PORT_SETTING,
    securityLayer: read("Globals", "security_layer")?.toLowerCase(),
  };
}

export function parseSesmanIni(ini: string) {
  const read = readIni(ini);
  const rawOffset = read("Sessions", "X11DisplayOffset") ?? "";
  return {
    deniesRootLogin: read("Security", "AllowRootLogin")?.toLowerCase() === "false",
    keepsDisconnected: read("Sessions", "KillDisconnected")?.toLowerCase() === "false",
    displayOffset: /^\d+$/.test(rawOffset) && Number.isSafeInteger(Number(rawOffset)) ? Number(rawOffset) : undefined,
  };
}

type ReadText = (path: string, signal: AbortSignal) => Promise<string>;
const readText: ReadText = (path, signal) => readFile(path, { encoding: "utf8", signal });

export interface RdpListeners {
  loopback: boolean;
  other: boolean;
}

export async function inspectRdpListeners(signal: AbortSignal, read: ReadText = readText,
  readSs = async (abort: AbortSignal) =>
    (await exec("ss", ["-Hltn", "sport", "=", ":" + RDP_PORT],
      { signal: abort, env: systemEnv, maxBuffer: 64 * 1024 })).stdout): Promise<RdpListeners> {
  let addresses: { value: string; expected: string }[];
  try {
    const sockets = await Promise.all([read("/proc/net/tcp", signal), read("/proc/net/tcp6", signal)]);
    addresses = sockets.flatMap((table, index) => table.split("\n").flatMap(line => {
      const [, local, , state] = line.trim().split(/\s+/);
      const [address, port] = local?.toUpperCase().split(":") ?? [];
      return state?.toUpperCase() === "0A" && port === TCP_PORT_HEX && address !== undefined
        ? [{ value: address, expected: index === 0 ? "0100007F" : "" }] : [];
    }));
  } catch {
    signal.throwIfAborted();
    const sockets = await readSs(signal);
    addresses = sockets.split("\n").filter(line => line.trim()).map(line => {
      const [state, , , local] = line.trim().split(/\s+/);
      if (state !== "LISTEN" || !local?.endsWith(":" + RDP_PORT)) {
        throw new Error("Could not identify RDP listeners.");
      }
      return { value: local, expected: RDP_HOST + ":" + RDP_PORT };
    });
  }
  return {
    loopback: addresses.some(({ value, expected }) => value === expected),
    other: addresses.some(({ value, expected }) => value !== expected),
  };
}

async function isFile(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); }
  catch (error) { if (isMissing(error)) return false; throw error; }
}

async function rdpServicesActive(signal: AbortSignal): Promise<boolean> {
  try {
    const { stdout } = await exec("systemctl", ["is-active", "xrdp.service", "xrdp-sesman.service"],
      { signal, env: systemEnv, maxBuffer: 4096 });
    const states = stdout.trim().split(/\s+/);
    return states.length === 2 && states.every(state => state === "active");
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === 3 || code === 4) return false;
    throw error;
  }
}

interface DesktopProbeOptions {
  platform?: NodeJS.Platform;
  fileExists?: typeof isFile;
  read?: ReadText;
  servicesActive?: typeof rdpServicesActive;
  listeners?: (signal: AbortSignal) => Promise<RdpListeners>;
  fingerprint?: (signal: AbortSignal) => Promise<string>;
  username?: typeof hostUser;
}

export async function probeDesktopStatus(signal?: AbortSignal, options: DesktopProbeOptions = {}): Promise<DesktopStatus> {
  const fileExists = options.fileExists ?? isFile;
  const read = options.read ?? readText;
  let installed = false;
  const status = (value: DesktopReadinessStatus, detail?: string, certificateFingerprint?: string): DesktopStatus => ({
    installed, status: value, ready: value === "ready", protocol: "rdp", listenHost: RDP_HOST, port: RDP_PORT,
    ...((value !== "unconfigured") ? { username: (options.username ?? hostUser)() } : {}),
    ...(certificateFingerprint ? { certificateFingerprint } : {}), ...(detail ? { detail } : {}),
  });
  if ((options.platform ?? process.platform) !== "linux") return status("unconfigured", "optional (not installed)");
  let deadline: AbortSignal | undefined;
  try {
    signal?.throwIfAborted();
    const [binary, config] = await Promise.all([fileExists(XRDP_BIN), fileExists(XRDP_INI)]);
    installed = binary || config;
    if (!installed) return status("unconfigured", "optional (not installed)");
    if (!binary || !config) return status("unconfigured", "xrdp or its configuration file is missing.");
    deadline = signalWithTimeout(signal, PROBE_TIMEOUT_MS);
    const [xrdp, sesman, listeners, xfce, xorgModule, xorgConfig, services] = await Promise.all([
      read(XRDP_INI, deadline).then(parseXrdpIni),
      read(SESMAN_INI, deadline).then(parseSesmanIni),
      (options.listeners ?? ((abort) => inspectRdpListeners(abort, read)))(deadline),
      fileExists("/usr/bin/xfce4-session"),
      fileExists("/usr/lib/xorg/modules/libxorgxrdp.so"),
      fileExists("/etc/X11/xrdp/xorg.conf"),
      (options.servicesActive ?? rdpServicesActive)(deadline),
    ]);
    deadline.throwIfAborted();
    if (!xrdp.loopbackOnly || listeners.other) {
      return status("degraded", `RDP must listen only on ${RDP_HOST}:${RDP_PORT}.`);
    }
    if (xrdp.securityLayer !== "tls" && xrdp.securityLayer !== "negotiate") {
      return status("degraded", "xrdp must negotiate TLS.");
    }
    if (!sesman.deniesRootLogin || !sesman.keepsDisconnected || (sesman.displayOffset ?? 0) < RDP_DISPLAY_OFFSET) {
      return status("degraded", "Check xrdp-sesman root login, disconnected sessions, and display offset.");
    }
    if (!xfce || !xorgModule || !xorgConfig) return status("degraded", "xorgxrdp or xfce4-session is missing.");
    if (!services || !listeners.loopback) return status("stopped", "xrdp or xrdp-sesman is stopped or RDP is not listening.");
    try {
      const fingerprint = await (options.fingerprint ?? ((abort) => probeRdpTlsFingerprint({ signal: abort })))(deadline);
      deadline.throwIfAborted();
      if (/^[a-f0-9]{64}$/.test(fingerprint)) return status("ready", undefined, fingerprint);
    } catch { signal?.throwIfAborted(); }
    return status("degraded", "RDP TLS handshake or certificate check failed.");
  } catch {
    signal?.throwIfAborted();
    return status("degraded", deadline?.aborted ? "Desktop readiness check timed out." : "Desktop configuration or listener status could not be read.");
  }
}
