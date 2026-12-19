import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  readdirSync,
  rmSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { validateLocalProxyUrl } from "vps-agent-gateway/client";
import { sshBinding, isVpb, viaProxy, type Deployment, type NodeConfig } from "../shared";
import { readDeployment } from "../deployment";
import { validateProxyTarget } from "./ssh-proxy";

export function check(value: unknown, reason = "INVALID_INPUT"): asserts value {
  if (!value) throw new Fault(reason);
}
export class Fault extends Error {}
export function validId(v: unknown): asserts v is string {
  check(typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(v));
}
export function config(raw: Record<string, unknown>): NodeConfig {
  const { id, name, sshAlias, sshProxyUrl, sshProxyTarget, clientProxyUrl, rdpLocalPort } = raw;
  validId(id);
  check(typeof name === "string" && name.trim() && !/[\p{Cc}\p{Cf}]/u.test(name) && name.length <= 48);
  check(typeof sshAlias === "string", "SSH_ALIAS");
  const out: NodeConfig = { id, name: name.trim(), sshAlias };
  const { sshUser, sshPort, identityFile } = raw;
  if (sshUser !== undefined) {
    try {
      validateProxyTarget(sshAlias);
    } catch {
      throw new Fault("SSH_ADDRESS");
    }
    check(typeof sshUser === "string" && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(sshUser), "SSH_USER");
    check(
      typeof sshPort === "number" && Number.isInteger(sshPort) && sshPort > 0 && sshPort <= 65535,
      "SSH_PORT",
    );
    out.sshUser = sshUser;
    out.sshPort = sshPort;
    if (identityFile !== undefined) {
      check(
        typeof identityFile === "string" &&
          isAbsolute(identityFile) &&
          !/^[\\/]{2}|[\p{Cc}"%$]|\.pub$/iu.test(identityFile) &&
          (process.platform !== "win32" || /^[a-z]:[\\/][^:]+$/i.test(identityFile)),
        "SSH_IDENTITY",
      );
      out.identityFile = identityFile;
    }
  } else {
    check(
      sshPort === undefined &&
        identityFile === undefined &&
        /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(sshAlias),
      "SSH_ALIAS",
    );
  }
  try {
    if (sshProxyUrl) {
      check(typeof sshProxyUrl === "string");
      out.sshProxyUrl = validateLocalProxyUrl(sshProxyUrl);
    }
    if (clientProxyUrl) {
      check(typeof clientProxyUrl === "string");
      out.clientProxyUrl = validateLocalProxyUrl(clientProxyUrl);
    }
    if (sshProxyTarget) {
      check(out.sshProxyUrl && typeof sshProxyTarget === "string");
      out.sshProxyTarget = validateProxyTarget(sshProxyTarget);
    }
  } catch {
    throw new Fault("PROXY_CONFIG");
  }
  if (raw.proxyMode !== undefined) {
    const mode = raw.proxyMode;
    check(
      mode === "direct" || mode === "all" || mode === "desktop" || mode === "vpb" || mode === "vpb-desktop",
      "PROXY_CONFIG",
    );
    out.proxyMode = mode;
    check(mode === "direct" || isVpb(out) || out.sshProxyUrl, "PROXY_CONFIG");
  }
  if (isVpb(out)) {
    const protocol = raw.vpbProtocol === undefined ? "auto" : raw.vpbProtocol;
    check(protocol === "auto" || protocol === "hysteria2" || protocol === "anytls", "VPB_CONFIG");
    out.vpbProtocol = protocol;
  } else check(raw.vpbProtocol === undefined, "VPB_CONFIG");
  if (rdpLocalPort !== undefined) {
    check(
      typeof rdpLocalPort === "number" &&
        Number.isInteger(rdpLocalPort) &&
        rdpLocalPort >= 1024 &&
        rdpLocalPort <= 65535,
      "PORT",
    );
    out.rdpLocalPort = rdpLocalPort;
  }
  return out;
}
type NodeRecord = { desktopInstalled?: boolean; config: NodeConfig; fingerprint?: string; sealedVpb?: string; deployment?: Deployment };
export function privateRoot(dir: string) {
  mkdirSync(dir, { mode: 0o700, recursive: true });
  check(
    !lstatSync(dir).isSymbolicLink() && realpathSync(dir).toLowerCase() === resolve(dir).toLowerCase(),
    "PRIVATE_DIR",
  );
  if (process.platform === "win32") {
    // Set an explicit user-only DACL on our own newly created or existing app subfolder.
    execFileSync(
      join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        [
          "$ErrorActionPreference='Stop'",
          "$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User",
          "$path=$env:VAG_PRIVATE_DIR",
          "$a=[IO.Directory]::GetAccessControl($path)",
          "if($a.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid){exit 2}",
          "$a=[Security.AccessControl.DirectorySecurity]::new()",
          "$a.SetAccessRuleProtection($true,$false)",
          "$a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))",
          "[IO.Directory]::SetAccessControl($path,$a)",
          "$r=[IO.Directory]::GetAccessControl($path).GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])",
          "if($r.Count -ne 1 -or $r[0].IdentityReference -ne $sid){exit 3}",
        ].join(";"),
      ],
      { windowsHide: true, timeout: 12000, stdio: "ignore", env: { ...process.env, VAG_PRIVATE_DIR: dir } },
    );
  } else check((lstatSync(dir).mode & 0o077) === 0, "PRIVATE_DIR");
}
export function sweep(dir: string) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (item.isSymbolicLink()) continue;
    if (item.isDirectory() && /^vag-browser-[a-z0-9]{6}$/i.test(item.name)) {
      const path = join(dir, item.name),
        marker = join(path, ".vag-owner");
      try {
        const stat = lstatSync(marker);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 12 || realpathSync(path) !== path) continue;
        const raw = readFileSync(marker, "utf8");
        if (!/^[1-9][0-9]{0,8}$/.test(raw)) continue;
        try {
          process.kill(Number(raw), 0);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ESRCH") rmSync(path, { recursive: true, maxRetries: 2 });
        }
      } catch {
        /* If ownership or liveness is uncertain, leave the directory alone. */
      }
    }
    if (item.isFile() && /^(?:session-[\da-f-]{36}\.rdp|nodes-[\da-f-]{36}\.tmp)$/.test(item.name))
      unlinkSync(join(dir, item.name));
  }
}

export class Store {
  readonly path: string;
  records = new Map<string, NodeRecord>();
  constructor(public dir: string) {
    this.path = join(dir, "nodes.json");
    if (existsSync(this.path)) {
      const stat = lstatSync(this.path);
      check(stat.isFile() && stat.nlink === 1 && stat.size < 1024 * 1024, "CONFIG_INVALID");
      for (const entry of JSON.parse(readFileSync(this.path, "utf8"))) {
        const clean = config(entry.config);
        check(
          !this.records.has(clean.id) && (!entry.fingerprint || /^[a-f0-9]{64}$/.test(entry.fingerprint)),
        );
        const sealedVpb = isVpb(clean) ? entry.sealedVpb : undefined;
        check(
          sealedVpb === undefined ||
            (typeof sealedVpb === "string" &&
              sealedVpb.length <= 32768 &&
              /^[A-Za-z0-9+/]+=*$/.test(sealedVpb)),
          "CONFIG_INVALID",
        );
        this.records.set(clean.id, {
          config: clean, fingerprint: entry.fingerprint || undefined, sealedVpb,
          deployment: readDeployment(entry.deployment),
          desktopInstalled: typeof entry.desktopInstalled === "boolean" ? entry.desktopInstalled : undefined,
        });
      }
    }
  }
  save(node: NodeConfig, fingerprint?: string, imported?: string) {
    const clean = config({ ...node }),
      previous = this.records.get(node.id);
    const sealedVpb = isVpb(clean)
      ? (imported ??
        (previous && sshBinding(previous.config) === sshBinding(clean) ? previous.sealedVpb : undefined))
      : undefined;
    check(!isVpb(clean) || sealedVpb, "VPB_CONFIG");
    const same =
      previous &&
      previous.sealedVpb === sealedVpb &&
      sshBinding(previous.config) === sshBinding(clean) &&
      isVpb(previous.config) === isVpb(clean) &&
      viaProxy(previous.config, "desktop") === viaProxy(clean, "desktop") &&
      (["sshAlias", "sshProxyUrl", "sshProxyTarget"] as const).every((k) => previous.config[k] === clean[k]);
    const pin = fingerprint ?? (same ? previous.fingerprint : undefined);
    check(!pin || /^[a-f0-9]{64}$/.test(pin));
    const desktopInstalled = fingerprint ? true : previous && sshBinding(previous.config) === sshBinding(clean)
      ? previous.desktopInstalled : undefined;
    const deployment = previous && sshBinding(previous.config) === sshBinding(clean) &&
      previous.config.sshProxyTarget === clean.sshProxyTarget ? previous.deployment : undefined;
    this.commit(new Map(this.records).set(clean.id, { config: clean, fingerprint: pin, sealedVpb, desktopInstalled, deployment }));
  }
  rememberDeployment(id: string, progress?: Deployment) {
    const record = this.records.get(id);
    check(record, "NODE_CHANGED");
    const deployment = readDeployment(progress);
    check(!progress || deployment, "DEPLOY_CHECK");
    this.commit(new Map(this.records).set(id, { ...record, deployment }));
    return deployment;
  }
  rememberDesktop(id: string, installed: boolean) {
    const record = this.records.get(id);
    if (!record || record.desktopInstalled === installed) return;
    this.commit(new Map(this.records).set(id, { ...record, desktopInstalled: installed }));
  }
  remove(id: string) {
    const next = new Map(this.records);
    next.delete(id);
    this.commit(next);
  }
  private commit(next: Map<string, NodeRecord>) {
    const tmp = join(this.dir, "nodes-" + randomUUID() + ".tmp");
    const raw = JSON.stringify([...next.values()]);
    check(Buffer.byteLength(raw) < 1024 * 1024, "CONFIG_INVALID");
    writeFileSync(tmp, raw, { mode: 0o600, flag: "wx", flush: true });
    try {
      renameSync(tmp, this.path);
    } catch (error) {
      unlinkSync(tmp);
      throw error;
    }
    this.records = next;
  }
}
