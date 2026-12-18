import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { request } from "node:http";
import { createCipheriv, randomBytes } from "node:crypto";
import { ssh } from "./tunnel";
import { check, Fault } from "./store";
import { viaProxy, isVpb, type NodeConfig, type ConnectionInfo } from "../shared";

export async function resolveConnection(node: NodeConfig): Promise<ConnectionInfo> {
  if (node.sshUser) return { host: node.sshAlias, port: node.sshPort ?? 22, username: node.sshUser,
    identityFile: node.identityFile, customRoute: false };
  const { stdout } = await promisify(execFile)(ssh, ["-G", "-F", join(homedir(), ".ssh", "config"), node.sshAlias],
    { windowsHide: true, timeout: 8000, maxBuffer: 262144 });
  return parseConnection(stdout);
}

export async function parseConnection(text: string): Promise<ConnectionInfo> {
  const lines = text.split(/\r?\n/);
  const values = (key: string) => lines.filter(l => l.startsWith(key + " ")).map(l => l.slice(key.length + 1).trim());
  const host = values("hostname")[0], username = values("user")[0], port = Number(values("port")[0]);
  check(host && username && Number.isInteger(port) && port > 0 && port <= 65535, "SSH_ALIAS");
  const files: string[] = [];
  for (const value of values("identityfile")) {
    const file = value.replace(/^~[\\/]/, () => homedir() + "/").replace(/%[dhpr]/g,
      k => ({ "%d": homedir(), "%h": host, "%p": String(port), "%r": username })[k]!);
    if (isAbsolute(file) && await stat(file).then(s => s.isFile(), () => false)) files.push(join(file));
  }
  return { host, username, port, identityFile: files.length === 1 ? files[0] : undefined,
    ambiguous: files.length > 1, customRoute: [...values("proxyjump"), ...values("proxycommand")].some(v => v !== "none") };
}

export async function sendToCoWork(node: NodeConfig, info: ConnectionInfo, token: string) {
  check(!info.ambiguous && !info.customRoute && !(viaProxy(node, "gateway") && (isVpb(node) || node.sshProxyTarget)), "CW_ROUTE");
  try {
    const { id, key } = JSON.parse(await readFile(join(homedir(), ".cowork", "vag-import.json"), "utf8"));
    check(/^[a-f0-9]{32}$/.test(id) && /^[a-f0-9]{64}$/.test(key));
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "hex"), iv);
    const payload = JSON.stringify({ name: node.name, host: info.host, port: info.port, username: info.username,
      identityFile: info.identityFile, proxyUrl: viaProxy(node, "gateway") ? node.sshProxyUrl : undefined, token });
    const body = Buffer.concat([iv, cipher.update(payload), cipher.final(), cipher.getAuthTag()]);
    const code = await new Promise<number | undefined>((resolve, reject) => {
      const req = request({ socketPath: "\\\\.\\pipe\\cowork-vag-" + id, method: "POST", path: "/import",
        headers: { "Content-Length": body.length }, agent: false, signal: AbortSignal.timeout(90000) },
        res => { res.resume(); resolve(res.statusCode); });
      req.on("error", reject);
      req.end(body);
    });
    check(code === 201, code === 409 ? "CW_EXISTS" : code === 403 ? "DECLINED" : "CW_SAVE");
  } catch (e) {
    if (e instanceof Fault && e.message !== "INVALID_INPUT") throw e;
    throw new Fault("CW_OFFLINE");
  }
}

export function timedCopy(board: { writeText(s: string): Promise<void>; readText(): Promise<string>; clear(): void }) {
  let timer: NodeJS.Timeout | undefined, last = "";
  async function clear() {
    clearTimeout(timer);
    const previous = last;
    last = "";
    try { if (previous && await board.readText() === previous && !last) board.clear(); } catch { /* clipboard busy */ }
  }
  return { clear, async copy(token: string) {
    await board.writeText(token);
    clearTimeout(timer);
    last = token;
    timer = setTimeout(clear, 60000);
  } };
}
