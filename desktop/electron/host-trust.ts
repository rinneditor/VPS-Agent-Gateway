import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, rmSync, statSync } from "node:fs";
import { isVpb, type NodeConfig } from "../shared";
import { check, Fault } from "./store";
import { options, ssh, sshError, trustFile } from "./tunnel";

export function hostFingerprint(line: string) {
  const parts = line.trim().split(/\s+/);
  check(
    parts.length === 3 && /^(ssh-(ed25519|rsa)|ecdsa-sha2-nistp(256|384|521))$/.test(parts[1]),
    "HOST_KEY",
  );
  const key = Buffer.from(parts[2], "base64");
  check(
    key.length > 16 &&
      key.length <= 16384 &&
      key.toString("base64") === parts[2] &&
      key.readUInt32BE(0) === parts[1].length &&
      key.subarray(4, 4 + parts[1].length).toString() === parts[1],
    "HOST_KEY",
  );
  return parts[1] + " · SHA256:" + createHash("sha256").update(key).digest("base64").replace(/=+$/, "");
}
function handshake(node: NodeConfig, signal: AbortSignal, candidate?: string) {
  const { args, env } = options(node, "gateway", candidate);
  args.push("-o", "ClearAllForwardings=yes", node.sshAlias);
  if (!candidate) args.push("true");
  return new Promise<void>((resolve, reject) => {
    const child = execFile(
      ssh,
      args,
      { env, signal, timeout: 22000, maxBuffer: 32768, windowsHide: true },
      (error, _out, stderr) => {
        if (signal.aborted) return reject(new Fault("DECLINED"));
        if (candidate && existsSync(candidate)) return resolve();
        if (error || candidate) return reject(sshError(stderr, node));
        resolve();
      },
    );
    child.stdin?.on("error", () => {}).end();
  });
}
export async function verifyHost(
  node: NodeConfig,
  signal: AbortSignal,
  confirm: (fingerprint: string) => Promise<boolean>,
  run = handshake,
) {
  if (!node.sshUser) return;
  if (node.identityFile) {
    try {
      check(statSync(node.identityFile).isFile());
    } catch {
      throw new Fault("SSH_IDENTITY");
    }
  }
  // Match VPB bootstrap or the configured gateway route. No authentication during discovery.
  const target = isVpb(node) ? { ...node, proxyMode: "direct" as const } : node;
  const file = trustFile(node);
  if (!existsSync(file)) {
    const temp = file + "." + randomUUID() + ".candidate";
    try {
      await run(target, signal, temp);
      const line = readFileSync(temp, "utf8").trim();
      const expected = node.sshPort === 22 ? node.sshAlias : "[" + node.sshAlias + "]:" + node.sshPort;
      check(line.split(/\s/)[0].toLowerCase() === expected.toLowerCase(), "HOST_KEY");
      check(await confirm(hostFingerprint(line)), "DECLINED");
      signal.throwIfAborted();
      writeFileSync(file, line + "\n", { flag: "wx", mode: 0o600 });
    } finally {
      rmSync(temp, { force: true });
    }
  }
  await run(target, signal);
}
