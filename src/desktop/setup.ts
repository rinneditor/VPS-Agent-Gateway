import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, open, readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import type { UserInfo } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { RDP_PORT } from "../sdk/protocol.js";
import type { DesktopStatus } from "../sdk/protocol.js";
import { GatewayError } from "../security/guard.js";
import { desktopDirectory, readDesktopFile, writeDesktopFile } from "./files.js";
import { patchIni } from "./ini.js";
import { parseXrdpIni, probeDesktopStatus, RDP_DISPLAY_OFFSET, SESMAN_INI, XRDP_INI, XRDP_PORT_SETTING } from "./probe.js";

const DESKTOP_PACKAGES = [
  "xfce4-session", "xfwm4", "xfce4-panel", "xfdesktop4", "xfce4-settings", "xfce4-terminal",
  "thunar", "dbus-x11", "xrdp", "xorgxrdp", "xauth", "x11-utils", "x11-xserver-utils", "xinput",
  "xdg-user-dirs", "fonts-noto-cjk",
];
const XRDP_UNITS = ["xrdp.service", "xrdp-sesman.service"];
const SYSTEMCTL = "/usr/bin/systemctl";
const SESSION_MARKER = "# Managed by VAG desktop setup";
const XSESSION = "#!/bin/sh\n" + SESSION_MARKER + "\nunset SESSION_MANAGER DBUS_SESSION_BUS_ADDRESS\nexec startxfce4\n";
const COMPOSITING = '<property name="use_compositing" type="bool" value="false"/>';

export function patchXrdpIni(ini: string): string {
  return patchIni(ini, { Globals: { port: XRDP_PORT_SETTING, security_layer: "tls" } });
}

export function patchSesmanIni(ini: string): string {
  return patchIni(ini, {
    Security: { AllowRootLogin: "false" },
    Sessions: { MaxSessions: "1", KillDisconnected: "false", DisconnectedTimeLimit: "0",
      IdleTimeLimit: "0", X11DisplayOffset: String(RDP_DISPLAY_OFFSET) },
  });
}

interface XfconfElement {
  tag: string;
  name?: string;
  start: number;
  openEnd: number;
  closeStart: number;
  end: number;
  children: XfconfElement[];
}

function invalidXml(): GatewayError {
  return new GatewayError(400, "DESKTOP_XFWM_XML", "The XFCE compositor configuration is not a supported xfconf XML file.");
}

function xfconfChannel(xml: string): XfconfElement {
  const roots: XfconfElement[] = [];
  const stack: XfconfElement[] = [];
  const tags = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<\/?[A-Za-z][\w:.-]*(?:[^<>"']|"[^"]*"|'[^']*')*>/g;
  let previousEnd = 0;
  for (const match of xml.matchAll(tags)) {
    const source = match[0];
    const start = match.index;
    if (xml.slice(previousEnd, start).includes("<")) throw invalidXml();
    previousEnd = start + source.length;
    if (source.startsWith("<!--") || source.startsWith("<?")) continue;
    const tag = /^<\/?([\w:.-]+)/.exec(source)![1]!;
    if (source.startsWith("</")) {
      const element = stack.pop();
      if (!element || element.tag !== tag) throw invalidXml();
      element.closeStart = start;
      element.end = previousEnd;
      continue;
    }
    const attributes = source.slice(tag.length + 1).matchAll(/\s+([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g);
    const name = Array.from(attributes).find(field => field[1] === "name");
    const element = { tag, name: name?.[2] ?? name?.[3], start, openEnd: previousEnd, closeStart: previousEnd,
      end: previousEnd, children: [] };
    (stack.at(-1)?.children ?? roots).push(element);
    if (!source.endsWith("/>")) stack.push(element);
  }
  const channel = roots[0];
  if (xml.slice(previousEnd).trim() || stack.length || roots.length !== 1 ||
      channel?.tag !== "channel" || channel.name !== "xfwm4") throw invalidXml();
  return channel;
}

function xfconfProperty(parent: XfconfElement, name: string): XfconfElement | undefined {
  const matches = parent.children.filter(item => item.tag === "property" && item.name === name);
  if (matches.length > 1) throw invalidXml();
  return matches[0];
}

export function mergeXfwmCompositing(xml: string): string {
  const newline = /\r\n|\n|\r/.exec(xml)?.[0] ?? "\n";
  const generalProperty = ['  <property name="general" type="empty">', "    " + COMPOSITING, "  </property>"].join(newline);
  if (!xml.trim()) return ['<?xml version="1.0" encoding="UTF-8"?>', '<channel name="xfwm4" version="1.0">',
    generalProperty, "</channel>", ""].join(newline);
  const channel = xfconfChannel(xml);
  const general = xfconfProperty(channel, "general");
  const setting = general && xfconfProperty(general, "use_compositing");
  if (setting) {
    if (setting.children.length) throw invalidXml();
    return xml.slice(0, setting.start) + COMPOSITING + xml.slice(setting.end);
  }
  const container = general ?? channel;
  const inner = general ? "    " + COMPOSITING : generalProperty;
  const indent = general ? "  " : "";
  if (container.openEnd === container.end) {
    return xml.slice(0, container.end - 2) + ">" + newline + inner + newline + indent +
      "</" + container.tag + ">" + xml.slice(container.end);
  }
  const before = xml.slice(0, container.closeStart);
  const closeIndent = /(?:\r\n|\n|\r)([ \t]*)$/.exec(before)?.[1];
  const prefix = closeIndent === undefined ? before + newline : before.slice(0, before.length - closeIndent.length);
  return prefix + inner + newline + (closeIndent ?? indent) + xml.slice(container.closeStart);
}

interface UserOptions { forceXsession?: boolean; noCompositorDisable?: boolean }

export async function configureDesktopUser(home: string, options: UserOptions = {}): Promise<boolean> {
  const xsession = await readDesktopFile(join(home, ".xsession"));
  const sessionText = xsession.contents?.toString("utf8");
  const managed = sessionText?.split(/\r?\n/, 3)[1] === SESSION_MARKER;
  const preserved = sessionText !== undefined && !managed && !options.forceXsession;
  const xmlPath = join(home, ".config", "xfce4", "xfconf", "xfce-perchannel-xml", "xfwm4.xml");
  if (!options.noCompositorDisable) await desktopDirectory(dirname(xmlPath), true);
  const xfwm = options.noCompositorDisable ? undefined : await readDesktopFile(xmlPath);
  const originalXml = xfwm?.contents?.toString("utf8") ?? "";
  const updatedXml = xfwm && mergeXfwmCompositing(originalXml);
  const executable = process.platform === "win32" || ((xsession.stat?.mode ?? 0) & 0o777) === 0o755;
  if (!preserved && (sessionText !== XSESSION || !executable)) {
    await writeDesktopFile(xsession, XSESSION, 0o755);
  }
  if (xfwm && updatedXml !== undefined && updatedXml !== originalXml) await writeDesktopFile(xfwm, updatedXml, 0o600);
  return preserved;
}

// Sudo receives a fixed script and two allowlisted filenames. Configuration
// bytes travel over stdin so no user-controlled shell text is evaluated.
const SYSTEM_FILE_REPLACE = [
  "set -eu",
  "PATH=/usr/sbin:/usr/bin:/sbin:/bin",
  'case "$1" in xrdp.ini|sesman.ini) ;; *) exit 1 ;; esac',
  'dir=/etc/xrdp',
  'path="$dir/$1"',
  'expected="$2"',
  'payload="$3"',
  'check_file() {',
  '  [ "$(realpath -e -- "$dir")" = "$dir" ]',
  '  mode=$(stat -c %a -- "$dir")',
  '  [ "$(stat -c %u -- "$dir")" = 0 ]',
  '  [ "$((0$mode & 022))" -eq 0 ]',
  '  [ ! -L "$path" ]',
  '  [ -f "$path" ]',
  '  [ "$(stat -c %h -- "$path")" = 1 ]',
  '  current=$(sha256sum -- "$path" | cut -d " " -f 1)',
  '  [ "$current" = "$expected" ]',
  '}',
  'check_file',
  'temp=$(mktemp -- "$dir/.vag-desktop-XXXXXXXX")',
  'trap \'rm -f -- "$temp"\' EXIT',
  'cat > "$temp"',
  '[ "$(sha256sum -- "$temp" | cut -d " " -f 1)" = "$payload" ]',
  'chown --reference="$path" -- "$temp"',
  'chmod --reference="$path" -- "$temp"',
  'check_file',
  'mv -fT -- "$temp" "$path"',
].join("\n");

interface CommandResult { code: number | null; output: string }

function command(bin: string, args: string[], input?: Buffer, tty = false, fd?: number): Promise<CommandResult> {
  return new Promise((resolveCommand, reject) => {
    const child = spawn(bin, args, { cwd: "/", stdio: [input ? "pipe" : tty ? "inherit" : "ignore",
      "pipe", "ignore", fd ?? "ignore"], env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" } });
    let output = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { output = (output + chunk).slice(-32768); });
    let inputError: Error | undefined;
    child.stdin?.on("error", error => { inputError = error; });
    if (input) child.stdin?.end(input);
    child.once("error", reject);
    child.once("close", (code) => {
      if (inputError && code === 0) reject(inputError);
      else resolveCommand({ code, output });
    });
  });
}

function setupError(message: string): GatewayError {
  return new GatewayError(500, "DESKTOP_SETUP_FAILED", message);
}

interface SetupOptions extends UserOptions {
  vagHome?: string;
  nonInteractive?: boolean;
  report?: (message: string) => void;
}

interface ConfigChange { name: string; before: Buffer; after: Buffer }

async function prepareConfig(vagHome: string, name: string, path: string, patch: (text: string) => string): Promise<ConfigChange> {
  const { contents: before } = await readDesktopFile(path);
  if (!before) throw setupError("An xrdp configuration file is missing.");
  const source = before.toString("utf8");
  if (!Buffer.from(source).equals(before)) throw setupError("Use UTF-8 for the xrdp configuration files.");
  const after = Buffer.from(patch(source));
  const backup = await readDesktopFile(join(vagHome, "backup-" + name));
  if (!backup.stat) await writeDesktopFile(backup, before, 0o600, true);
  else if (process.platform !== "win32" && (backup.stat.mode & 0o777) !== 0o600) {
    throw setupError("Existing xrdp backups must have mode 0600.");
  }
  return { name, before, after };
}

function publiclyAllowedRdp(ufw: string): boolean {
  if (!/^Status: active\s*$/m.test(ufw)) return false;
  return ufw.split("\n").some(line => {
    const [destination, action, source] = line.trim().split(/\s{2,}/);
    if (!destination || !/^ALLOW(?: IN)?$/.test(action ?? "") || !source ||
        /^(?:127\.|::1(?:\/128)?(?: |$))/.test(source)) return false;
    if (/^Anywhere(?:\s|\(|$)/.test(destination)) return true;
    return Array.from(destination.matchAll(/(?:^|[ ,])(\d{1,5})(?::(\d{1,5}))?(?=[ ,/]|$)/g))
      .some(match => Number(match[1]) <= RDP_PORT && Number(match[2] ?? match[1]) >= RDP_PORT);
  });
}

export async function setupDesktop(options: SetupOptions = {}): Promise<DesktopStatus> {
  if (process.platform !== "linux" || process.getuid?.() === 0) {
    throw setupError("Run desktop setup as the ordinary VAG account on Ubuntu.");
  }
  const release = await readFile("/etc/os-release", "utf8");
  if (!/^ID=["']?ubuntu["']?$/m.test(release) || !/^VERSION_ID=["']?(22\.04|24\.04|26\.04)["']?$/m.test(release)) {
    throw setupError("Ubuntu 22.04, 24.04, or 26.04 is required.");
  }
  if (process.env.VAG_DESKTOP_NO_SUDO === "1") throw setupError("Desktop setup requires sudo. Use desktop status for a read-only check.");
  const interactive = !options.nonInteractive && Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const user = userInfo();
  const vagHome = resolve(options.vagHome ?? process.env.VAG_HOME ?? join(user.homedir, ".vag"));
  if (parse(vagHome).root === vagHome) throw setupError("Use a dedicated VAG data directory.");
  await desktopDirectory(user.homedir);
  const lock = await open(user.homedir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    // flock locks the inherited open description until this setup closes it.
    if ((await command("/usr/bin/flock", ["-n", "3"], undefined, false, lock.fd)).code !== 0) {
      throw setupError("A desktop setup is already running for this account.");
    }
    return await configureDesktopSystem(user, vagHome, interactive, options);
  } finally { await lock.close(); }
}

interface DesktopSystem {
  run: typeof command;
  probe: () => Promise<DesktopStatus>;
  xrdpIni: string;
  sesmanIni: string;
}

export async function configureDesktopSystem(user: Pick<UserInfo<string>, "username" | "homedir">,
  vagHome: string, interactive: boolean, options: SetupOptions,
  { run, probe, xrdpIni, sesmanIni }: DesktopSystem =
    { run: command, probe: probeDesktopStatus, xrdpIni: XRDP_INI, sesmanIni: SESMAN_INI }): Promise<DesktopStatus> {
  const report = options.report ?? (() => {});
  const sudo = (bin: string, args: string[], input?: Buffer) =>
    run("/usr/bin/sudo", [...(interactive ? [] : ["-n"]), "--", bin, ...args], input, interactive);
  async function admin(bin: string, args: string[], failure: string, input?: Buffer) {
    if ((await sudo(bin, args, input)).code !== 0) throw setupError(failure);
  }
  const systemctl = (args: string[], failure: string) => admin(SYSTEMCTL, args, failure);
  const readSystemctl = async (args: string[]) => (await run(SYSTEMCTL, args)).output.trim();
  async function replace(name: string, before: Buffer, after: Buffer) {
    const digest = createHash("sha256").update(before).digest("hex");
    const payloadDigest = createHash("sha256").update(after).digest("hex");
    await admin("/bin/sh", ["-c", SYSTEM_FILE_REPLACE, "vag-desktop", name, digest, payloadDigest],
      "Could not replace an xrdp configuration file. Check ownership, symbolic links, and concurrent changes.", after);
  }
  if (!(await readSystemctl(["show", "--property=Version", "--value"]))) {
    throw setupError("The systemd system manager is unavailable.");
  }
  await desktopDirectory(vagHome, true);
  const unitStates = await Promise.all(XRDP_UNITS.map(unit => readSystemctl(["is-enabled", unit])));
  if (unitStates.some(state => state.startsWith("masked"))) throw setupError("An xrdp unit is masked. Check the system service configuration.");
  const activeUnits = (await Promise.all(XRDP_UNITS.map(unit => readSystemctl(["is-active", unit]))))
    .flatMap((state, index) => state === "active" ? [XRDP_UNITS[index]!] : []);
  const newUnits = XRDP_UNITS.filter((_unit, index) => unitStates[index] === "not-found" || !unitStates[index]);
  const packages = await run("/usr/bin/dpkg-query", ["-W", "-f=${Package}\t${db:Status-Status}\n", ...DESKTOP_PACKAGES]);
  const installed = new Set(packages.output.split(/\r?\n/).filter(line => line.endsWith("\tinstalled"))
    .map(line => line.slice(0, line.indexOf("\t"))));
  const missing = DESKTOP_PACKAGES.filter(name => !installed.has(name));
  const applied: ConfigChange[] = [];
  let maskAttempted = false;
  let activationAttempted = false;
  let enablingAttempted = false;
  let priorLoopback = false;
  let status: DesktopStatus;
  try {
    if (missing.length) {
      maskAttempted = true;
      await systemctl(["mask", "--runtime", ...XRDP_UNITS], "Could not secure xrdp units before installing packages.");
      report("Installing the XFCE and xrdp packages.");
      await admin("/usr/bin/apt-get", ["update"], "APT could not update its package index.");
      report("VAG_DESKTOP_APT_UPDATED");
      await admin("/usr/bin/env", ["DEBIAN_FRONTEND=noninteractive", "/usr/bin/apt-get", "install",
        "-y", "--no-install-recommends", "-o", "DPkg::Options::=--force-confold", ...missing], "APT could not install the desktop packages.");
      report("VAG_DESKTOP_APT_INSTALLED");
      if (newUnits.length) await systemctl(["disable", ...newUnits], "Could not keep newly installed xrdp units disabled before configuration.");
    }
    const xrdp = await prepareConfig(vagHome, "xrdp.ini", xrdpIni, patchXrdpIni);
    const sesman = await prepareConfig(vagHome, "sesman.ini", sesmanIni, patchSesmanIni);
    priorLoopback = parseXrdpIni(xrdp.before.toString("utf8")).loopbackOnly;
    if (await configureDesktopUser(user.homedir, options)) {
      report("Kept the existing .xsession. Use --force-xsession to install the VAG XFCE startup script.");
    }
    const groups = await run("/usr/bin/id", ["-nG", "xrdp"]);
    const addSslGroup = !groups.output.split(/\s+/).includes("ssl-cert");
    if (addSslGroup) await admin("/usr/sbin/usermod", ["-aG", "ssl-cert", "xrdp"], "Could not grant xrdp access to its TLS key.");
    for (const change of [xrdp, sesman]) {
      if (change.before.equals(change.after)) continue;
      await replace(change.name, change.before, change.after);
      applied.push(change);
    }
    if (maskAttempted) {
      await systemctl(["unmask", "--runtime", ...XRDP_UNITS], "Could not remove the installation masks from the xrdp units.");
      maskAttempted = false;
    }
    if (applied.length || missing.length || addSslGroup || activeUnits.length !== XRDP_UNITS.length) {
      activationAttempted = true;
      await systemctl(["restart", ...XRDP_UNITS], "Could not restart xrdp and xrdp-sesman.");
    }
    // Ubuntu 22.04's daemon can report active before its child starts listening.
    const startupDeadline = performance.now() + 6000;
    status = await probe();
    while (status.status === "stopped" && performance.now() < startupDeadline) {
      await delay(250);
      status = await probe();
    }
    if (!status.ready) throw setupError("RDP is not ready. " + (status.detail ?? "Run vag desktop status."));
    if (unitStates.some(state => state !== "enabled")) {
      enablingAttempted = true;
      await systemctl(["enable", "--now", ...XRDP_UNITS], "Could not enable xrdp and xrdp-sesman.");
    }
  } catch (error) {
    const rollback: unknown[] = [];
    async function recover(action: () => Promise<void>) {
      try { await action(); } catch (failure) { rollback.push(failure); }
    }
    if (activationAttempted || enablingAttempted) {
      await recover(() => systemctl(["stop", ...XRDP_UNITS], "Could not stop xrdp during rollback."));
    }
    for (const change of applied.reverse()) {
      await recover(() => replace(change.name, change.after, change.before));
    }
    if (missing.length || enablingAttempted || (activationAttempted && !priorLoopback)) {
      const toDisable = activationAttempted && !priorLoopback ? XRDP_UNITS
        : XRDP_UNITS.filter((_unit, index) => unitStates[index] !== "enabled");
      for (const unit of toDisable) {
        const state = await readSystemctl(["is-enabled", unit]).catch(() => "");
        if (state === "enabled" || state === "enabled-runtime") {
          await recover(() => systemctl(["disable", unit], "Could not disable xrdp during rollback."));
        }
      }
    }
    if (maskAttempted && rollback.length === 0) {
      await recover(() => systemctl(["unmask", "--runtime", ...XRDP_UNITS], "Could not remove the xrdp installation masks."));
    }
    if ((activationAttempted || enablingAttempted) && priorLoopback && activeUnits.length && rollback.length === 0) {
      await recover(() => systemctl(["start", ...activeUnits], "Could not restore the prior xrdp service state."));
    }
    if (rollback.length) throw setupError("Desktop setup and rollback did not complete. Check xrdp, xrdp-sesman, and the VAG INI backups.");
    throw error;
  }

  const password = await sudo("/usr/bin/passwd", ["-S", "--", user.username]).catch(() => undefined);
  if (password?.code !== 0 || /\s(?:L|NP|LK)\s/.test(password.output)) {
    report("RDP uses PAM. Run passwd as the desktop user to set a local password if needed.");
  }
  const hasUfw = await access("/usr/sbin/ufw", constants.X_OK).then(() => true, () => false);
  if (hasUfw) {
    const firewall = await sudo("/usr/sbin/ufw", ["status"]).catch(() => undefined);
    if (firewall?.code === 0 && publiclyAllowedRdp(firewall.output)) {
      report("Warning: UFW allows RDP from a non-loopback source. Review the existing firewall rule.");
    }
  }
  return status;
}
