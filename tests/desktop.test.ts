import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import { X509Certificate, createHash } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { TLSSocket, createSecureContext } from "node:tls";
import { desktopCheck } from "../src/cli/doctor.js";
import {
  inspectRdpListeners, parseSesmanIni, parseXrdpIni, probeDesktopStatus, probeRdpTlsFingerprint,
  SESMAN_INI, XRDP_INI,
} from "../src/desktop/probe.js";
import {
  configureDesktopSystem, configureDesktopUser, mergeXfwmCompositing, patchSesmanIni, patchXrdpIni,
} from "../src/desktop/setup.js";
import { RDP_PORT } from "../src/sdk/protocol.js";
import type { DesktopStatus } from "../src/sdk/protocol.js";
import { scratch } from "./fixtures.js";

const NEGOTIATION = Buffer.from("030000130ed000000000000200080001000000", "hex");
const FULL_XRDP = "[Globals]\nport=tcp://127.0.0.1:3389\nsecurity_layer=tls\n";
const FULL_SESMAN = "[Security]\nAllowRootLogin=false\n[Sessions]\nKillDisconnected=false\nX11DisplayOffset=20\n";
const xfwmPath = (home: string) => join(home, ".config", "xfce4", "xfconf", "xfce-perchannel-xml", "xfwm4.xml");

async function listener(t: TestContext, accept: (socket: Socket) => void) {
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    accept(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return { server, port: (server.address() as AddressInfo).port };
}

test("RDP negotiates TLS on the same socket and returns the peer DER SHA-256", async (t) => {
  const dir = await scratch(t);
  const keyFile = join(dir, "key.pem");
  const certFile = join(dir, "cert.pem");
  let openssl = "openssl";
  if (process.platform === "win32" && !process.env.OPENSSL_BIN) {
    try {
      const gitDir = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
      const bundled = join(gitDir, "../../..", "usr/bin/openssl.exe");
      if (existsSync(bundled)) openssl = bundled;
    } catch {
      // Standalone OpenSSL can also be found on PATH.
    }
  }
  execFileSync(process.env.OPENSSL_BIN || openssl, [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-days", "1", "-subj", "/CN=localhost", "-keyout", keyFile, "-out", certFile,
  ], { stdio: "pipe" });
  const [key, cert] = await Promise.all([readFile(keyFile), readFile(certFile)]);
  const secureContext = createSecureContext({ key, cert });
  let request = Buffer.alloc(0);
  const { port } = await listener(t, socket => {
    socket.on("data", function receive(chunk: Buffer) {
      request = Buffer.concat([request, chunk]);
      if (request.length < 19) return;
      socket.off("data", receive);
      socket.write(NEGOTIATION.subarray(0, 8));
      setImmediate(() => {
        socket.write(NEGOTIATION.subarray(8));
        const tls = new TLSSocket(socket, { isServer: true, secureContext });
        tls.on("error", () => {});
      });
    });
  });
  const actual = await probeRdpTlsFingerprint({ port });
  assert.deepEqual(request, Buffer.from("03 00 00 13 0e e0 00 00 00 00 00 01 00 08 00 01 00 00 00".replaceAll(" ", ""), "hex"));
  assert.match(actual, /^[0-9a-f]{64}$/);
  assert.equal(actual, createHash("sha256").update(new X509Certificate(cert).raw).digest("hex"));
});

test("RDP refuses legacy selection, a short legacy packet, and negotiation failures", async (t) => {
  const legacy = Buffer.from(NEGOTIATION);
  legacy.writeUInt32LE(0, 15);
  const failure = Buffer.from(NEGOTIATION);
  failure[11] = 0x03;
  const legacyShort = Buffer.from("0300000b06d00000000000", "hex");
  for (const response of [legacy, failure, legacyShort]) {
    const { port } = await listener(t, socket => socket.once("data", () => socket.write(response)));
    await assert.rejects(probeRdpTlsFingerprint({ port }), /TLS/i);
  }
});

test("RDP stalls are cut off by the default timeout and an abort closes the probe", async (t) => {
  const { port } = await listener(t, () => {});
  const start = performance.now();
  await assert.rejects(probeRdpTlsFingerprint({ port }), { name: "TimeoutError" });
  assert.ok(performance.now() - start >= 1450);
  const cancel = new AbortController();
  const pending = probeRdpTlsFingerprint({ port, timeoutMs: 2500, signal: cancel.signal });
  cancel.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

test("RDP fails closed when the loopback connection is refused or the negotiated TLS handshake stalls", async (t) => {
  const { server, port } = await listener(t, () => {});
  await new Promise<void>(resolve => server.close(() => resolve()));
  await assert.rejects(probeRdpTlsFingerprint({ port }), { code: "ECONNREFUSED" });
  const stalled = await listener(t, socket => socket.once("data", () => socket.write(NEGOTIATION)));
  await assert.rejects(probeRdpTlsFingerprint({ port: stalled.port, timeoutMs: 100 }), { name: "TimeoutError" });
});

test("xrdp and sesman INI parsing requires an unambiguous secure configuration", () => {
  assert.deepEqual(parseXrdpIni(FULL_XRDP), { loopbackOnly: true, securityLayer: "tls" });
  for (const port of ["3389", "tcp://0.0.0.0:3389", "tcp://[::]:3389", "tcp://192.0.2.3:3389",
    "tcp://127.0.0.1:3389 tcp://0.0.0.0:3389"]) {
    assert.equal(parseXrdpIni("[Globals]\nport=" + port + "\n").loopbackOnly, false);
  }
  assert.equal(parseXrdpIni("[Globals]\nport=3389\n" + FULL_XRDP).loopbackOnly, false);
  assert.equal(parseXrdpIni("[Globals]\nport=3389\nport=tcp://127.0.0.1:3389\n").loopbackOnly, false);
  assert.deepEqual(parseSesmanIni(FULL_SESMAN), { deniesRootLogin: true, keepsDisconnected: true, displayOffset: 20 });
  assert.equal(parseSesmanIni(FULL_SESMAN.replace("Offset=20", "Offset=10")).displayOffset, 10);
});

test("RDP listener validation checks IPv4, IPv6, and nonprivileged ss fallback", async () => {
  const signal = new AbortController().signal;
  const ipv4 = "4: 0100007F:0D3D 00000000:0000 0A\n";
  const ipv6Wildcard = "4: 00000000000000000000000000000000:0D3D 0 0A\n";
  const read = (v4: string, v6: string) => async (path: string) => path.endsWith("tcp6") ? v6 : v4;
  assert.deepEqual(await inspectRdpListeners(signal, read(ipv4 + "5: 00000000:0D3D 0 01\n", "")),
    { loopback: true, other: false });
  assert.deepEqual(await inspectRdpListeners(signal, read(ipv4 + "5: 00000000:0D3D 0 0A\n", ipv6Wildcard)),
    { loopback: true, other: true });
  assert.deepEqual(await inspectRdpListeners(signal, read(ipv4, ipv6Wildcard)), { loopback: true, other: true });
  const unavailable = async () => { throw new Error("proc unavailable"); };
  assert.deepEqual(await inspectRdpListeners(signal, unavailable, async () => "LISTEN 0 50 127.0.0.1:3389 0.0.0.0:*\n"),
    { loopback: true, other: false });
  assert.deepEqual(await inspectRdpListeners(signal, unavailable, async () => "LISTEN 0 50 [::]:3389 [::]:*\n"),
    { loopback: false, other: true });
});

test("desktop status gates TLS on the service, listener and configuration checks", async () => {
  let networkCalls = 0;
  const fingerprint = "0b".repeat(32);
  const fixture = {
    platform: "linux" as const,
    fileExists: async () => true,
    read: async (path: string) => path === XRDP_INI ? FULL_XRDP : FULL_SESMAN,
    listeners: async () => ({ loopback: true, other: false }),
    servicesActive: async () => true,
    fingerprint: async () => { networkCalls++; return fingerprint; },
    username: () => "desktop-user",
  };
  const states = await Promise.all([
    probeDesktopStatus(undefined, { ...fixture, fileExists: async () => false }),
    probeDesktopStatus(undefined, { ...fixture, fileExists: async (path) => path !== XRDP_INI }),
    probeDesktopStatus(undefined, { ...fixture, servicesActive: async () => false }),
    probeDesktopStatus(undefined, { ...fixture, listeners: async () => ({ loopback: false, other: false }) }),
    probeDesktopStatus(undefined, { ...fixture, listeners: async () => ({ loopback: true, other: true }) }),
    probeDesktopStatus(undefined, { ...fixture, read: async (path) => path === XRDP_INI
      ? FULL_XRDP.replace("security_layer=tls", "security_layer=rdp") : FULL_SESMAN }),
    probeDesktopStatus(undefined, { ...fixture, read: async (path) => path === SESMAN_INI
      ? FULL_SESMAN.replace("Offset=20", "Offset=10") : FULL_XRDP }),
    probeDesktopStatus(undefined, { ...fixture, fileExists: async (path) => !path.endsWith("libxorgxrdp.so") }),
    probeDesktopStatus(undefined, { ...fixture, fingerprint: async () => { throw new Error("TLS broke"); } }),
    probeDesktopStatus(undefined, fixture),
  ]);
  assert.deepEqual(states.map(state => state.status), [
    "unconfigured", "unconfigured", "stopped", "stopped",
    "degraded", "degraded", "degraded", "degraded", "degraded", "ready",
  ]);
  assert.equal(states[0]?.installed, false);
  assert.equal(states[1]?.installed, true);
  assert.ok(states.slice(0, -1).every(state => !state.ready && !("certificateFingerprint" in state)));
  assert.deepEqual(states.at(-1), { installed: true, ready: true, status: "ready", protocol: "rdp",
    listenHost: "127.0.0.1", port: RDP_PORT, username: "desktop-user", certificateFingerprint: fingerprint });
  assert.equal(networkCalls, 1);
});

test("headless status and doctor perform only two existence checks", async () => {
  const checked: string[] = [];
  const probe = () => probeDesktopStatus(undefined, {
    platform: "linux",
    fileExists: async (path) => { checked.push(path); return false; },
    read: async () => { assert.fail("read on headless host"); },
    servicesActive: async () => { assert.fail("service query on headless host"); },
    listeners: async () => { assert.fail("listener query on headless host"); },
    fingerprint: async () => { assert.fail("network probe on headless host"); },
  });
  assert.deepEqual(await desktopCheck(probe), { status: "PASS", check: "desktop", detail: "optional (not installed)" });
  assert.deepEqual(checked, ["/usr/sbin/xrdp", XRDP_INI]);
});

test("INI patches preserve unrelated settings and comments, remove conflicting keys, and are idempotent", () => {
  const xrdp = "# keep\r\n[Globals]\r\n; another comment\r\nPORT = 3389 ; listen here\r\nport=3390\r\n" +
    "security_layer=negotiate\r\ncrypt_level=high\r\n[Xorg]\r\nport=-1";
  const patched = patchXrdpIni(xrdp);
  assert.equal(patched, "# keep\r\n[Globals]\r\n; another comment\r\nPORT = tcp://127.0.0.1:3389 ; listen here\r\n" +
    "security_layer=tls\r\ncrypt_level=high\r\n[Xorg]\r\nport=-1");
  assert.equal(patchXrdpIni(patched), patched);
  assert.throws(() => patchXrdpIni(xrdp + "\r\n[Globals]\r\nport=3400"), { code: "DESKTOP_INI_DUPLICATE_SECTION" });
  const sesman = "[Security]\n; preserve\nAllowRootLogin=true\n[Sessions]\nX11DisplayOffset=10\n" +
    "KillDisconnected=true\nPolicy=Default\n[Xorg]\nparam=Xorg\n";
  const updated = patchSesmanIni(sesman);
  assert.match(updated, /\nAllowRootLogin=false\n/);
  assert.match(updated, /\nMaxSessions=1\nDisconnectedTimeLimit=0\nIdleTimeLimit=0\n/);
  assert.match(updated, /\nX11DisplayOffset=20\nKillDisconnected=false\nPolicy=Default\n/);
  assert.match(updated, /\[Xorg\]\nparam=Xorg\n$/);
  assert.equal(patchSesmanIni(updated), updated);
});

test("XFCE merges its general compositor setting and preserves other groups and comments", () => {
  const other = '<property name="other" type="empty"><property name="use_compositing" type="bool" value="true"/></property>';
  const comment = '<!-- <property name="general" type="empty"/> -->';
  const input = '<?xml version="1.0"?>\n<channel name="xfwm4" version="1.0">\n  ' + comment +
    '\n  <property name="general" type="empty">\n    <property name="theme" type="string" value="Default"/>\n' +
    "  </property>\n  " + other + "\n</channel>\n";
  for (const original of [input, input.replace(/<property name="general" type="empty">[\s\S]*?<\/property>/,
    '<property name="general" type="empty"/>'), '<channel name="xfwm4" version="1.0"/>', ""]) {
    const updated = mergeXfwmCompositing(original);
    assert.match(updated, /name="use_compositing" type="bool" value="false"/);
    assert.equal(mergeXfwmCompositing(updated), updated);
  }
  const updated = mergeXfwmCompositing(input);
  assert.ok(updated.includes(other) && updated.includes(comment) && updated.includes('value="Default"'));
  assert.throws(() => mergeXfwmCompositing('<!DOCTYPE channel SYSTEM "file:///invalid"><channel name="xfwm4"/>'),
    { code: "DESKTOP_XFWM_XML" });
});

test("desktop user setup preserves .xsession by default and supports both override flags", async (t) => {
  const home = await scratch(t);
  const session = join(home, ".xsession");
  const original = "#!/bin/sh\nexec user-desktop\n";
  await writeFile(session, original);
  assert.equal(await configureDesktopUser(home, { noCompositorDisable: true }), true);
  assert.equal(await readFile(session, "utf8"), original);
  await assert.rejects(lstat(xfwmPath(home)), { code: "ENOENT" });
  assert.equal(await configureDesktopUser(home, { forceXsession: true }), false);
  const custom = await readFile(session, "utf8");
  assert.match(custom, /unset SESSION_MANAGER DBUS_SESSION_BUS_ADDRESS\nexec startxfce4\n$/);
  const xml = await readFile(xfwmPath(home), "utf8");
  assert.match(xml, /name="use_compositing" type="bool" value="false"/);
  assert.equal(await configureDesktopUser(home), false);
  assert.equal(await readFile(session, "utf8"), custom);
  assert.equal(await readFile(xfwmPath(home), "utf8"), xml);
  if (process.platform !== "win32") {
    assert.equal((await lstat(session)).mode & 0o777, 0o755);
    assert.equal((await lstat(xfwmPath(home))).mode & 0o777, 0o600);
  }
});

test("desktop setup refuses linked user files or parent directories before replacing files", async (t) => {
  const home = await scratch(t);
  const other = await scratch(t);
  const sentinel = join(other, "untouched");
  const kind = process.platform === "win32" ? "junction" : "dir";
  const target = process.platform === "win32" ? other : sentinel;
  const type = process.platform === "win32" ? "junction" : "file";
  const session = join(home, ".xsession");
  await writeFile(sentinel, "keep");
  await symlink(target, session, type);
  await assert.rejects(configureDesktopUser(home, { forceXsession: true }), { code: "UNSAFE_DESKTOP_FILE" });
  const alias = join(other, "home-alias");
  await symlink(home, alias, kind);
  await assert.rejects(configureDesktopUser(alias), { code: "UNSAFE_DESKTOP_FILE" });
  await rm(session);
  const config = join(home, ".config");
  await symlink(other, config, kind);
  await assert.rejects(configureDesktopUser(home), { code: "UNSAFE_DESKTOP_FILE" });
  await rm(config);
  await mkdir(dirname(xfwmPath(home)), { recursive: true });
  await symlink(target, xfwmPath(home), type);
  await assert.rejects(configureDesktopUser(home), { code: "UNSAFE_DESKTOP_FILE" });
  assert.equal(await readFile(sentinel, "utf8"), "keep");
  await assert.rejects(lstat(session), { code: "ENOENT" });
});

test("desktop install masks package starts, rolls back both INIs after a failed restart, and can be retried", async (t) => {
  const home = await scratch(t);
  const system = join(home, "etc");
  await mkdir(system);
  const vagHome = join(home, ".vag");
  const xrdpIni = join(system, "xrdp.ini");
  const sesmanIni = join(system, "sesman.ini");
  const oldRdp = "[Globals]\nport=3389\nsecurity_layer=negotiate\n";
  const oldSesman = "[Security]\nAllowRootLogin=true\n[Sessions]\nX11DisplayOffset=10\n";
  await writeFile(xrdpIni, oldRdp);
  await writeFile(sesmanIni, oldSesman);
  const events: string[] = [];
  let masked = false;
  let installed = false;
  let enabled = false;
  let active = false;
  let failRestart = true;
  let sslGroup = false;
  let startingChecks = 0;
  const result = (output = "", code = 0) => ({ code, output });
  const fingerprint = "ac".repeat(32);
  const ready: DesktopStatus = { protocol: "rdp", listenHost: "127.0.0.1", port: RDP_PORT,
    status: "ready", installed: true, ready: true, certificateFingerprint: fingerprint };
  const milestones: string[] = [];
  const install = () => configureDesktopSystem({ username: "desktop-fixture", homedir: home }, vagHome, false,
    { report: line => milestones.push(line) }, {
    xrdpIni, sesmanIni,
    probe: async () => {
      assert.ok(active);
      if (startingChecks === 0) return ready;
      startingChecks--;
      return { protocol: "rdp", listenHost: "127.0.0.1", port: RDP_PORT,
        status: "stopped", installed: true, ready: false };
    },
    async run(binary, args, input) {
      if (binary === "/usr/bin/systemctl") {
        if (args[0] === "show") return result("252");
        if (args[0] === "is-active") return result(active ? "active" : "inactive");
        if (args[0] === "is-enabled") return result(enabled ? "enabled" : installed ? "disabled" : "not-found");
      }
      if (binary === "/usr/bin/dpkg-query") {
        return installed ? result(args.slice(2).map(pkg => pkg + "\tinstalled\n").join("")) : result("", 1);
      }
      if (binary === "/usr/bin/id") return result(sslGroup ? "xrdp ssl-cert" : "xrdp");
      assert.equal(binary, "/usr/bin/sudo");
      assert.deepEqual(args.slice(0, 2), ["-n", "--"]);
      const [, , executable, operation] = args;
      switch (executable) {
        case "/usr/bin/systemctl":
          events.push(operation!);
          if (operation === "mask") masked = true;
          if (operation === "unmask") masked = false;
          if (operation === "restart") {
            assert.equal(masked, false);
            assert.equal(parseXrdpIni(await readFile(xrdpIni, "utf8")).loopbackOnly, true);
            assert.equal(parseSesmanIni(await readFile(sesmanIni, "utf8")).displayOffset, 20);
            if (failRestart) return result("", 1);
            active = true;
          }
          if (operation === "stop") active = false;
          if (operation === "enable") enabled = true;
          if (operation === "disable") enabled = false;
          return result();
        case "/usr/bin/apt-get":
          assert.equal(operation, "update");
          assert.ok(masked);
          events.push("apt-update");
          return result();
        case "/usr/bin/env":
          assert.ok(masked);
          assert.deepEqual(args.slice(3, 7), ["DEBIAN_FRONTEND=noninteractive", "/usr/bin/apt-get", "install", "-y"]);
          for (const pkg of ["xrdp", "xorgxrdp", "xfce4-session", "dbus-x11", "xfwm4", "xauth"])
            assert.ok(args.includes(pkg));
          assert.ok(args.includes("--no-install-recommends"));
          events.push("apt-install");
          installed = true;
          return result();
        case "/usr/sbin/usermod":
          sslGroup = true;
          return result();
        case "/bin/sh": {
          const name = args[6]!;
          assert.ok(name === "xrdp.ini" || name === "sesman.ini");
          const path = join(system, name);
          assert.ok(input);
          assert.equal(args[7], createHash("sha256").update(await readFile(path)).digest("hex"));
          assert.equal(args[8], createHash("sha256").update(input).digest("hex"));
          await writeFile(path, input);
          events.push("replace " + name);
          return result();
        }
        case "/usr/bin/passwd":
        case "/usr/sbin/ufw":
          return result();
      }
      assert.fail("unexpected desktop setup command");
    },
  });

  await assert.rejects(install(), /Could not restart xrdp/);
  assert.deepEqual(milestones, ["Installing the XFCE and xrdp packages.", "VAG_DESKTOP_APT_UPDATED", "VAG_DESKTOP_APT_INSTALLED"]);
  milestones.length = 0;
  assert.deepEqual(events, ["mask", "apt-update", "apt-install", "disable", "replace xrdp.ini", "replace sesman.ini",
    "unmask", "restart", "stop", "replace sesman.ini", "replace xrdp.ini"]);
  assert.equal(active, false);
  assert.equal(enabled, false);
  assert.equal(await readFile(xrdpIni, "utf8"), oldRdp);
  assert.equal(await readFile(sesmanIni, "utf8"), oldSesman);

  events.length = 0;
  failRestart = false;
  startingChecks = 3;
  assert.deepEqual(await install(), ready);
  assert.deepEqual(events, ["replace xrdp.ini", "replace sesman.ini", "restart", "enable"]);
  assert.equal(await readFile(join(vagHome, "backup-xrdp.ini"), "utf8"), oldRdp);
  assert.equal(await readFile(join(vagHome, "backup-sesman.ini"), "utf8"), oldSesman);
  events.length = 0;
  assert.deepEqual(await install(), ready);
  assert.deepEqual(events, []);
  assert.ok(!milestones.some(line => line.includes("APT_")));
});
