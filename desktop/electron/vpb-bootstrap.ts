import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
import type { NodeConfig, VpbPhase } from "../shared";
import { check, Fault } from "./store";
import { options, ssh, sshError } from "./tunnel";
import reader from "./vpb-profile.py";
import { lookup, download, latest, bundled, baseDigest, newer, stable } from "./vpb-release";

type Setup = { address?: string; port: number };
const remoteErrors = new Set([
  "VPB_RELEASE",
  "VPB_CHANGED",
  "VPB_ROLLED_BACK",
  "VPB_ROLLBACK_FAILED",
  "VPB_PLATFORM",
  "VPB_CONFIG",
  "VPB_PARTIAL",
  "VPB_STOPPED",
  "VPB_SUDO",
  "VPB_ADDRESS",
  "VPB_PORT",
  "VPB_DIGEST",
  "VPB_DOWNLOAD",
  "VPB_INSTALL",
  "VPB_BUSY",
]);

function publicAddress(value: unknown): asserts value is string {
  check(typeof value === "string" && isIPv4(value), "VPB_ADDRESS");
  const [a, b, c] = value.split(".").map(Number);
  check(
    !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    ),
    "VPB_ADDRESS",
  );
}

export function setupOptions(a: Record<string, unknown>): Setup | undefined {
  if (a.installVpb === undefined) {
    check(a.installAddress === undefined && a.installPort === undefined);
    return;
  }
  check(a.installVpb === true && (a.proxyMode === "vpb" || a.proxyMode === "vpb-desktop"));
  const address = a.installAddress,
    port = a.installPort === undefined ? 443 : a.installPort;
  if (address !== undefined) publicAddress(address);
  check(typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535, "VPB_PORT");
  return { address, port };
}

export function installScript(alias: string, address: string, port: number, release = bundled) {
  publicAddress(address);
  const name = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(alias)
    ? alias
    : "vag-" + createHash("sha256").update(alias).digest("hex").slice(0, 16);
  return transfer(release, { name, address, port });
}
function transfer(release: typeof bundled, params: Record<string, unknown>) {
  const { source, digest, version } = release;
  check(
    createHash("sha256").update(source).digest("hex") === digest && reader.includes(baseDigest),
    "VPB_DIGEST",
  );
  const payload = Buffer.from(
    JSON.stringify({
      ...params,
      source: source.toString("base64"),
      version: version === bundled.version ? undefined : version,
    }),
  ).toString("base64");
  return reader
    .replace('DIGEST = "' + baseDigest + '"', 'DIGEST = "' + digest + '"')
    .replace('payload = ""  # VAG_PAYLOAD', 'payload = "' + payload + '"');
}

type Step = "read" | "host" | "install";
function run(node: NodeConfig, signal: AbortSignal, step: Step, script?: string) {
  const direct = { ...node, proxyMode: "direct" as const };
  const { args, env } = options(direct);
  args.push("-o", "ClearAllForwardings=yes");
  if (step === "host") args.push("-G", node.sshAlias);
  else
    args.push(
      node.sshAlias,
      'test -x /usr/bin/python3 || exit 42; sudo -n /usr/bin/python3 -I - "${SSH_CONNECTION##* }"',
    );
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      ssh,
      args,
      { env, signal, windowsHide: true, timeout: step === "install" ? 210000 : 25000, maxBuffer: 65536 },
      (err, out, stderr) => {
        if (err) {
          if (err.killed) return reject(new Fault("VPB_TIMEOUT"));
          if (err.code === 255) return reject(sshError(stderr, direct));
          if (err.code === 42) return reject(new Fault("VPB_PLATFORM"));
          if (/sudo[: ]/i.test(stderr)) return reject(new Fault("VPB_SUDO"));
          return reject(new Fault(step === "install" ? "VPB_INSTALL" : "VPB_IMPORT"));
        }
        resolve(out.trim());
      },
    );
    child.stdin?.on("error", () => {}).end(script);
  });
}

// Installation is possible only on an explicit save and a successful, unambiguous absence check.
export async function bootstrapVpb(
  node: NodeConfig,
  signal: AbortSignal,
  setup?: Setup,
  progress: (phase: VpbPhase) => void = () => {},
  execute = run,
  resolveRelease: (s: AbortSignal) => Promise<typeof bundled> = execute === run
    ? latest
    : async () => bundled,
) {
  const step = async (kind: Step, script?: string) => {
    signal.throwIfAborted();
    const result = await execute(node, signal, kind, script);
    signal.throwIfAborted();
    if (remoteErrors.has(result)) throw new Fault(result);
    return result;
  };
  progress("checking");
  let raw = await step("read", reader);
  if (raw === "VPB_MISSING") {
    check(setup, "VPB_MISSING");
    const address = setup.address ?? /^hostname[ \t]+(\S+)[ \t]*$/im.exec(await step("host"))?.[1];
    publicAddress(address);
    const script = installScript(node.sshAlias, address, setup.port, await resolveRelease(signal));
    progress("installing");
    const result = await step("install", script);
    check(result === "VPB_INSTALLED" || result === "VPB_EXISTS", "VPB_INSTALL");
    progress("importing");
    raw = await step("read", reader);
    check(raw !== "VPB_MISSING", "VPB_INSTALL");
  }
  return { raw };
}

export async function manageVpb(
  node: NodeConfig,
  signal: AbortSignal,
  confirm?: (from: string, to: string) => Promise<boolean>,
  execute = run,
  resolveRelease = lookup,
  fetchScript = download,
) {
  const status = async () => {
    const raw = await execute(
      node,
      signal,
      "read",
      reader.replace('payload = ""  # VAG_PAYLOAD', 'payload = "status"'),
    );
    if (remoteErrors.has(raw) || raw === "VPB_MISSING") throw new Fault(raw);
    try {
      const { version, digest } = JSON.parse(raw);
      check(
        typeof version === "string" &&
          (stable.test(version) || version === "builtin" || version === "legacy" || version === "unknown") &&
          typeof digest === "string" &&
          /^[a-f0-9]{64}$/.test(digest),
      );
      check(version !== "builtin" || digest === baseDigest);
      return {
        current:
          version === "builtin"
            ? bundled.version
            : version === "legacy"
              ? "早期版"
              : version === "unknown"
                ? "未识别"
                : version,
        digest,
      };
    } catch {
      throw new Fault("VPB_CONFIG");
    }
  };
  const { current, digest } = await status();
  const release = await resolveRelease(signal, !!confirm);
  const result = {
    current,
    latest: release.version,
    kind: release.kind,
    canUpgrade: release.kind === "stable" && (current === "早期版" || newer(release.version, current)),
  };
  if (!confirm) return result;
  check(result.canUpgrade && release.kind === "stable", "VPB_CHANGED");
  check(await confirm(current, release.version), "DECLINED");
  signal.throwIfAborted();
  const script = await fetchScript(release, signal);
  signal.throwIfAborted();
  const out = await execute(node, signal, "install", transfer(script, { expected: digest }));
  if (remoteErrors.has(out)) throw new Fault(out);
  check(out === "VPB_UPGRADED", "VPB_INSTALL");
  const after = await status();
  check(after.current === release.version && after.digest === release.digest, "VPB_CHANGED");
  return { ...result, current: after.current, canUpgrade: false };
}
