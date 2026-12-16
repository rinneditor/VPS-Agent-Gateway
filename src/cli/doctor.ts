import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, parse } from "node:path";
import { CDP_PORT, findExecutable, loopbackPortAvailable } from "../browser/manager.js";
import { parseXrdpIni, probeDesktopStatus, XRDP_INI } from "../desktop/probe.js";
import { buildCleanChildEnv, hostCliDirs, hostUser, validateTimezone } from "../security/guard.js";
import { capture, spawnManaged } from "../runners/process.js";
import { DEFAULT_PORT } from "../server/server.js";

export interface DoctorResult { status: "PASS" | "WARN" | "FAIL"; check: string; detail: string }

function result(status: DoctorResult["status"], check: string, detail: string): DoctorResult {
  return { status, check, detail };
}

export async function desktopCheck(probe = probeDesktopStatus): Promise<DoctorResult> {
  const desktop = await probe();
  if (desktop.status === "unconfigured" && !desktop.installed) {
    return result("PASS", "desktop", "optional (not installed)");
  }
  if (desktop.status !== "ready") return result("FAIL", "desktop", desktop.detail ?? desktop.status);
  const [config, xsession] = await Promise.all([
    readFile(XRDP_INI, "utf8").then(parseXrdpIni).catch(() => undefined),
    lstat(join(homedir(), ".xsession")).catch(() => undefined),
  ]);
  if (config?.securityLayer !== "tls" || !config.loopbackOnly) {
    return result("FAIL", "desktop", "xrdp must specify a loopback listener and security_layer=tls");
  }
  if (!xsession?.isFile()) return result("FAIL", "desktop", "a regular ~/.xsession is required");
  return result("PASS", "desktop", `RDP TLS on ${desktop.listenHost}:${desktop.port}`);
}

export async function doctor(dataDir: string): Promise<DoctorResult[]> {
  const timezone = process.env.VAG_TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const user = hostUser();
  const cwd = parse(dataDir).root || dirname(process.execPath);
  const env = buildCleanChildEnv({ home: dataDir, user, cliDirs: hostCliDirs() });
  const run = (bin: string, args: string[], childEnv = env) =>
    capture(spawnManaged, { bin, args, cwd, env: childEnv }, 3000).catch(() => undefined);
  const linux = process.platform === "linux";
  const binaries = [
    ["claude"], ["codex"], ["agy"], ["opencode"],
    ["Xvfb"], ["google-chrome-stable"], ["script"],
  ];
  const [sshd, linger, meminfo, paths, ports, desktop] = await Promise.all([
    (async () => {
      if (!linux) return;
      const native = await run("sshd", ["-T"]);
      if (native?.code === 0) return native;
      return await run("sudo", ["-n", "sshd", "-T"]);
    })(),
    linux && user ? run("loginctl", ["show-user", user, "--property=Linger", "--value"]) : undefined,
    linux ? readFile("/proc/meminfo", "utf8").catch(() => "") : "",
    Promise.all(binaries.map((names) => findExecutable(env, ...names))),
    Promise.all([DEFAULT_PORT, CDP_PORT].map(loopbackPortAvailable)),
    desktopCheck(),
  ]);
  const output = [result(Number(process.versions.node.split(".")[0]) >= 22 ? "PASS" : "FAIL", "node", process.version)];
  if (sshd?.code === 0) {
    const forwarding = /^allowtcpforwarding yes\s*$/mi.test(sshd.stdout);
    const gateway = /^gatewayports no\s*$/mi.test(sshd.stdout);
    output.push(result(forwarding && gateway ? "PASS" : "FAIL", "sshd",
      "AllowTcpForwarding " + (forwarding ? "yes" : "requires yes") +
      ", GatewayPorts " + (gateway ? "no" : "requires no")));
  } else output.push(result("WARN", "sshd", "sshd -T unavailable"));
  const lingerValue = linger?.stdout.trim().replace(/^Linger=/, "");
  output.push(linger?.code === 0 ? result(lingerValue === "yes" ? "PASS" : "FAIL", "linger", lingerValue ?? "unknown")
    : result("WARN", "linger", "loginctl status unavailable"));
  const swapKiB = /^SwapTotal:\s+(\d+) kB/m.exec(meminfo)?.[1];
  output.push(swapKiB === undefined ? result("WARN", "swap", "swap status unavailable")
    : result(Number(swapKiB) >= 1024 ** 2 ? "PASS" : "WARN", "swap", Math.floor(Number(swapKiB) / 1024) + " MiB"));
  try { output.push(result("PASS", "timezone", validateTimezone(timezone))); }
  catch { output.push(result("FAIL", "timezone", "invalid IANA time zone")); }
  for (const [i, names] of binaries.entries()) {
    output.push(result(paths[i] ? "PASS" : "WARN", names[0] ?? "command", paths[i] ? "available" : "unavailable"));
  }
  const apiAddress = "127.0.0.1:" + DEFAULT_PORT;
  let vagListening = false;
  if (linux && !ports[0]) {
    const [unit, sockets] = await Promise.all([
      run("systemctl", ["--user", "show", "vag.service", "--property=MainPID", "--value"],
        { ...env, XDG_RUNTIME_DIR: "/run/user/" + process.getuid?.() }),
      run("ss", ["-H", "-ltnp", "sport = :" + DEFAULT_PORT]),
    ]);
    const pid = unit?.stdout.trim() ?? "";
    vagListening = unit?.code === 0 && /^[1-9]\d*$/.test(pid) && sockets?.code === 0 &&
      sockets.stdout.split("\n").some((line) => line.trim().split(/\s+/)[3] === apiAddress &&
        line.includes("pid=" + pid + ","));
  }
  output.push(result(ports[0] || vagListening ? "PASS" : "WARN", apiAddress,
    ports[0] ? "free" : vagListening ? "VAG is listening" : "in use"));
  output.push(result(ports[1] ? "PASS" : "WARN", "127.0.0.1:" + CDP_PORT, ports[1] ? "free" : "in use"));
  output.push(desktop);
  return output;
}
