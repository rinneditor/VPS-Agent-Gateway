import test, { type TestContext } from "node:test";
import "./profiles.test";
import "./deployment.test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { createSecureContext, TLSSocket } from "node:tls";
import { bootstrapVpb, setupOptions, installScript } from "../electron/vpb-bootstrap";
import { createHash, X509Certificate } from "node:crypto";
import { once, EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { VagClientError } from "vps-agent-gateway/client";
import { VpbPool, coreConfig, parseProfile, openProfile, selectCore } from "../electron/vpb";
import { config, Store, sweep, Fault } from "../electron/store";
import { validateProxyTarget, quotePath } from "../electron/ssh-proxy";
import { hostedCallback } from "../electron/browser";
import { parseReply } from "../electron/account";
import { validate } from "../electron/ipc";
import { Monitor, interval, unchanged } from "../electron/monitor";
import { PassThrough } from "node:stream";
import { probeRoute } from "../electron/route";
import { proxyMode, viaProxy } from "../shared";
import { Gateway, reserve, options, sshError } from "../electron/tunnel";
import { Desktop, fileBody, ready } from "../electron/rdp";
import { Frames, outcome } from "../electron/login";
import type { View } from "../shared";
import type { DesktopStatus } from "vps-agent-gateway/protocol";

const node = { id: "one", name: "Node", sshAlias: "demo-server", rdpLocalPort: 13600 };
function storeFor(t: TestContext) {
  const path = mkdtempSync(join(process.env.VAG_TEST_TMP ?? tmpdir(), "vag-desktop-test-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const s = new Store(path);
  s.save(node);
  return s;
}
test("literal loopback proxies and DNS SSH destinations only", () => {
  assert.equal(
    config({ ...node, sshProxyUrl: "socks5h://localhost:7897" }).sshProxyUrl,
    "socks5h://127.0.0.1:7897",
  );
  assert.equal(validateProxyTarget("vag-ssh.internal"), "vag-ssh.internal");
  for (const v of ["::1", "127.0.0.300", "-x", "host name", "x:y", "x%h", "example.org&x", "example.io\n"])
    assert.throws(() => validateProxyTarget(v));
  for (const alias of ["-o", "a b", "a|b", "a%p"]) assert.throws(() => config({ ...node, sshAlias: alias }));
  assert.throws(() => config({ ...node, clientProxyUrl: "https://example.com:1234" }));
  assert.throws(() => quotePath("x&y"));
});
test("store persists only whitelisted fields and invalidates trust on destination change", (t) => {
  const s = storeFor(t);
  s.save({ ...node, token: "synthetic" } as typeof node, "a".repeat(64));
  assert.ok(!readFileSync(s.path, "utf8").includes("synthetic"));
  const reloaded = new Store(s.dir);
  assert.equal(reloaded.records.get("one")?.fingerprint, "a".repeat(64));
  reloaded.save({ ...node, sshAlias: "another-server" });
  assert.equal(reloaded.records.get("one")?.fingerprint, undefined);
  for (const name of ["session-12345678-1234-1234-1234-123456789abc.rdp", "other.rdp"])
    writeFileSync(join(s.dir, name), "fixture");
  sweep(s.dir);
  assert.deepEqual(readdirSync(s.dir).sort(), ["nodes.json", "other.rdp"]);
});
test("window-specific IPC rejects extraneous fields, impersonation and mismatched confirmation", () => {
  for (const op of ["delete", "save", "quit", "connect", "diagnose", "shell"])
    assert.throws(() => validate(true, op, {}));
  for (const op of ["code", "clipboard", "input", "ack"])
    assert.throws(() => validate(false, op, { id: "a" }));
  assert.throws(() => validate(true, "input", { type: "refresh", profileId: "other" }));
  assert.throws(() => validate(true, "input", { type: "text", text: "a".repeat(513) }));
  assert.throws(() => validate(false, "delete", { id: "one", key: "a:123", confirmation: "b" }));
  validate(false, "delete", { id: "one", key: "a:123", confirmation: "a" });
});
test("native window controls are not exposed over renderer IPC", () => {
  for (const login of [true, false])
    for (const action of ["hide", "minimize", "maximize"])
      assert.throws(() => validate(login, "window", { action }));
});
test("hosted callback retains the matched state and rejects mismatches", () => {
  const u = new URL("https://example.test/?state=expected");
  const spec = { redirectOrigin: "https://example.test", redirectPath: "/cb" };
  assert.deepEqual(hostedCallback("synthetic#expected", u, spec), { code: "synthetic", state: "expected" });
  assert.throws(() => hostedCallback("synthetic#other", u, spec));
  assert.throws(() => hostedCallback("https://other.test/cb?code=x&state=expected", u, spec));
});
test("frames coalesce while rendering and late frames cannot switch tabs", () => {
  const seen: number[] = [];
  const f = new Frames((e) => {
    if (e.type === "frame") seen.push(e.seq);
  });
  f.push({ type: "tabs", tabs: [{ id: "a", title: "", origin: "", active: true }] });
  for (let i = 1; i <= 6; i++)
    f.push({ type: "frame", seq: i, tabId: "a", width: 800, height: 680, dataBase64: "", format: "jpeg" });
  f.ack(1);
  f.push({ type: "tabs", tabs: [] });
  f.ack(6);
  assert.deepEqual(seen, [1, 6]);
});
test("auth requires terminal and status agreement, even on late cache failures", () => {
  const end = { type: "succeeded", profileId: "a", auth: { status: "authenticated" } } as const;
  assert.equal(outcome(end, "unknown")[0], "failure");
  assert.equal(outcome(end, "authenticated")[0], "success");
  assert.equal(outcome({ type: "browser_opened", profileId: "a" }, "authenticated")[0], "failure");
  assert.match(
    outcome(
      { type: "failed", code: "BROWSER_CACHE_CLEAR_FAILED", message: "", profileId: "a" },
      "authenticated",
    )[1],
    /已登录/,
  );
});
test("stale profile, old gateway and injected RDP fields fail closed", () => {
  assert.throws(() => unchanged([{ ...({} as any), id: "a", instanceId: "new" }], "a:old"));
  assert.throws(() => ready(undefined));
  assert.throws(() => fileBody(13389, "a\npassword:s:bad"));
  assert.match(fileBody(13389, "test").toString("utf16le"), /authentication level:i:2/);
});
test("fixed port collision leaves the existing service alone", async (t) => {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
  });
  await assert.rejects(reserve((server.address() as any).port), /PORT/);
  assert.ok(server.listening);
});
test("real TLS on forwarded port gates TOFU, rotation and both launch modes", async (t) => {
  const cert = readFileSync("../tests/fixtures/rdp-test-cert.pem");
  const secureContext = createSecureContext({
    cert,
    key: readFileSync("../tests/fixtures/rdp-test-key.pem"),
  });
  const listener = createServer((s) => {
    s.on("error", () => {});
    s.once("data", () => {
      s.write(Buffer.from("030000130ed000000000000200080001000000", "hex"));
      new TLSSocket(s, { isServer: true, secureContext }).on("error", () => {});
    });
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => {
    listener.close();
  });
  const sha = new X509Certificate(cert).fingerprint256.replaceAll(":", "").toLowerCase();
  const d: DesktopStatus = {
    installed: true,
    ready: true,
    status: "ready",
    protocol: "rdp",
    listenHost: "127.0.0.1",
    port: 3389,
    certificateFingerprint: "1".repeat(64),
  };
  const g = { request: async () => ({ desktop: d }) } as unknown as Gateway;
  const store = storeFor(t);
  let prompts = 0,
    accept = false,
    closed = 0,
    fail = false;
  const v: View = { config: node, state: "online", auth: {}, cancelling: [] };
  const launch = () => {
    const fake = new EventEmitter();
    queueMicrotask(() => fake.emit(fail ? "error" : "spawn"));
    return fake;
  };
  const r = new Desktop(
    store,
    v,
    () => {},
    async () => {
      prompts++;
      return accept;
    },
    async (_n, _d, signal) => ({
      port: (listener.address() as any).port,
      signal,
      close: async () => {
        closed++;
      },
    }),
    undefined,
    launch as any,
  );
  for (const only of [false, true]) await assert.rejects(r.start(g, only), /RDP_CERT/);
  assert.equal(prompts, 0);
  assert.equal(closed, 2);
  d.certificateFingerprint = sha;
  await assert.rejects(r.start(g, true), /DECLINED/);
  assert.equal(store.records.get(node.id)?.fingerprint, undefined);
  accept = true;
  await r.start(g, true);
  await r.stop();
  await r.start(g, false);
  assert.equal(prompts, 2);
  assert.equal(readdirSync(store.dir).filter((x) => x.endsWith(".rdp")).length, 1);
  await r.stop();
  assert.deepEqual(readdirSync(store.dir), ["nodes.json"]);
  fail = true;
  await assert.rejects(r.start(g, false), /RDP_LAUNCH/);
  assert.deepEqual(readdirSync(store.dir), ["nodes.json"]);
  let embedded: AbortSignal | undefined;
  await r.start(g, false, async (port, signal) => {
    assert.equal(port, (listener.address() as any).port);
    embedded = signal;
  });
  assert.deepEqual(readdirSync(store.dir), ["nodes.json"]);
  assert.equal(embedded?.aborted, false);
  await r.stop();
  assert.equal(embedded?.aborted, true);
  await assert.rejects(
    r.start(g, false, async () => {
      throw Error("RDP_ACCOUNT");
    }),
    /RDP_ACCOUNT/,
  );
  assert.equal(v.rdp, undefined);
  store.save(node, "a".repeat(64));
  accept = false;
  await assert.rejects(r.start(g, true), /DECLINED/);
  assert.equal(store.records.get(node.id)?.fingerprint, "a".repeat(64));
});
test("parallel 401 refresh is shared, writes are not replayed, retry-after is respected", async () => {
  let reads = 0;
  const g = new Gateway(
    node,
    { signal: new AbortController().signal, port: 12345, close: async () => {} },
    async () => {
      reads++;
      await delay(5);
      return "synthetic";
    },
  );
  const old = await g.refresh();
  const get = () =>
    g.request(async (c) => {
      if (c === old) throw new VagClientError(401, "UNAUTHORIZED", "");
      return 1;
    });
  await Promise.all([get(), get(), get()]);
  assert.equal(reads, 2);
  let writes = 0;
  await assert.rejects(
    g.request(async () => {
      writes++;
      throw new VagClientError(401, "UNAUTHORIZED", "");
    }, true),
  );
  assert.equal(writes, 1);
  await assert.rejects(
    g.request(async () => {
      throw new VagClientError(429, "AUTH_RATE_LIMIT", "", 30);
    }),
  );
  assert.ok(g.blockedUntil > Date.now() + 28000);
  await assert.rejects(get(), /AUTH_RATE_LIMIT/);
});
test("ten minutes in the tray queries runs only, disconnect invalidates stale responses", async () => {
  let runs = 0,
    infos = 0;
  const m = new Monitor(
    node,
    () => {},
    () => false,
    async (_n, _d, signal) => ({ port: 12345, signal, async close() {} }),
    (_n, api) =>
      ({
        signal: api.signal,
        blockedUntil: 0,
        async refresh() {},
        async close() {},
        request: async (fn: any) =>
          fn({
            listRuns: () => {
              runs++;
              return { runs: [] };
            },
            info: () => {
              infos++;
              return {};
            },
            listProfiles: () => ({ profiles: [] }),
          }),
      }) as unknown as Gateway,
  );
  await Promise.all([m.connect(), m.connect()]);
  assert.equal(infos, 1);
  assert.ok((m.view.gatewayMs ?? 0) > 0);
  for (let now = interval(false, false); now <= 600000; now += interval(false, false)) await m.tick();
  assert.equal(runs, 21);
  assert.equal(infos, 1);
  await m.stop();
  assert.equal(m.view.gatewayMs, undefined);
  await m.tick();
  assert.equal(runs, 21);
});

test("an expired tunnel cannot publish a previous connection's late result", async () => {
  let complete!: (value: unknown) => void;
  const pending = new Promise((r) => {
    complete = r;
  });
  let generation = 0;
  const m = new Monitor(
    node,
    () => {},
    () => true,
    async (_n, _d, signal) => ({ port: 12345, signal, async close() {} }),
    (_n, api) => {
      const id = ++generation;
      return {
        signal: api.signal,
        blockedUntil: 0,
        async refresh() {},
        async close() {},
        request: async (fn: any) =>
          fn({
            listRuns: () => ({ runs: [] }),
            info: () => (id === 1 ? pending : { timezone: "UTC" }),
            listProfiles: () => ({ profiles: [] }),
          }),
      } as unknown as Gateway;
    },
  );
  const old = m.connect();
  await delay(5);
  await m.stop();
  await m.connect();
  complete({ timezone: "old" });
  await assert.rejects(old);
  assert.equal(m.view.info?.timezone, "UTC");
  await m.stop();
});
test("a timed out RDP probe never confirms a pin or launches anything", async (t) => {
  const s = storeFor(t);
  const d: DesktopStatus = {
    installed: true,
    ready: true,
    status: "ready",
    protocol: "rdp",
    listenHost: "127.0.0.1",
    port: 3389,
    certificateFingerprint: "1".repeat(64),
  };
  const g = { request: async () => ({ desktop: d }) } as unknown as Gateway;
  let closed = 0;
  const view: View = { config: node, state: "online", auth: {}, cancelling: [] };
  const r = new Desktop(
    s,
    view,
    () => {},
    async () => assert.fail("unexpected trust"),
    async (_node, _dest, signal) => ({
      port: 1234,
      signal,
      async close() {
        closed++;
      },
    }),
    async () => {
      throw new DOMException("", "TimeoutError");
    },
  );
  await assert.rejects(r.start(g, false), /RDP_TLS/);
  assert.equal(closed, 1);
  assert.equal(view.rdp, undefined);
  assert.equal(s.records.get(node.id)?.fingerprint, undefined);
});
test("embedded host accepts only bounded geometry and explicit display commands", () => {
  const a = { id: "one", x: 10, y: 30, width: 1280, height: 720 };
  assert.equal(validate(false, "viewport", a), a);
  for (const value of [-1, 0.1, NaN, 32769, "100", null])
    assert.throws(() => validate(false, "viewport", { ...a, width: value }));
  for (const field of ["secret", "port", "hwnd", "password", "server"])
    assert.throws(() => validate(false, "viewport", { ...a, [field]: "bad" }));
  for (const action of ["fit", "dynamic", "actual", "full", "restore", "dock", "detach", "hide"])
    validate(false, "display", { id: "one", action });
  assert.throws(() => validate(false, "display", { id: "one", action: "fit\nstop" }));
  assert.throws(() => validate(true, "viewport", a));
});
test("account replies never accept malformed secrets, banners or mismatched operations", () => {
  const secret = "x".repeat(40);
  assert.equal(parseReply("read", "VAG1 " + secret), secret);
  assert.equal(parseReply("read", "MISSING"), "MISSING");
  assert.equal(parseReply("verify", "SESSION"), "SESSION");
  for (const reply of [
    "SESSION",
    "VAG1 " + secret + "x",
    "VAG1 " + secret + "\nOTHER",
    "VAG1 " + secret.slice(1),
    "VAG1 " + secret.slice(1) + "!",
  ])
    assert.throws(() => parseReply("read", reply), /RDP_ACCOUNT/);
  assert.throws(() => parseReply("create", "MISSING"));
  assert.throws(() => parseReply("verify", "VAG1 " + secret));
});
test("a reused run ID cannot cancel another task", async () => {
  let cancelled = false;
  const m = new Monitor(
    node,
    () => {},
    () => false,
    async (_n, _d, signal) => ({ port: 12345, signal, async close() {} }),
    (_n, api) =>
      ({
        signal: api.signal,
        blockedUntil: 0,
        async refresh() {},
        async close() {},
        request: async (fn: any) =>
          fn({
            listRuns: () => ({ runs: [{ runId: "a", startedAt: 100 }] }),
            info: () => ({}),
            listProfiles: () => ({ profiles: [] }),
            cancel: () => {
              cancelled = true;
            },
          }),
      }) as unknown as Gateway,
  );
  await m.connect();
  await assert.rejects(m.cancel("a", 99), /RUN_NOT_FOUND/);
  assert.equal(cancelled, false);
  await m.stop();
});

const proxied = { ...node, sshProxyUrl: "http://127.0.0.1:7897", sshProxyTarget: "vag-ssh.internal" };
test("legacy routes are preserved and enabled modes require a local proxy", () => {
  assert.equal(proxyMode(config({ ...node })), "direct");
  assert.equal(proxyMode(config(proxied)), "all");
  for (const proxyMode of ["desktop", "all", "automatic", "", null, false])
    assert.throws(() => config({ ...node, proxyMode }), /PROXY_CONFIG/);
  assert.throws(() => config({ ...proxied, proxyMode: "invalid" }), /PROXY_CONFIG/);
  assert.throws(
    () => config({ ...proxied, proxyMode: "desktop", sshProxyUrl: "http://example.org:7897" }),
    /PROXY_CONFIG/,
  );
  for (const proxyMode of ["direct", "desktop", "all"] as const) {
    const n = config({ ...proxied, proxyMode });
    for (const channel of ["gateway", "desktop"] as const) {
      const enabled = proxyMode === "all" || proxyMode === channel;
      assert.equal(viaProxy(n, channel), enabled);
      const { args, env } = options(n, channel);
      assert.equal(
        args.some((a) => a.startsWith("ProxyCommand=")),
        enabled,
      );
      assert.ok(args.includes("StrictHostKeyChecking=yes"));
      if (enabled) {
        assert.equal(env.VAG_SSH_PROXY, n.sshProxyUrl);
        assert.equal(env.VAG_SSH_TARGET, n.sshProxyTarget);
        assert.ok(!args.join(" ").includes(n.sshProxyTarget!));
      }
      assert.equal(sshError("failure", n, channel).message, enabled ? "SSH_PROXY" : "SSH_DOWN");
      assert.equal(sshError("Host key verification failed", n, channel).message, "HOST_KEY");
    }
  }
  assert.throws(() => options({ ...node, proxyMode: "desktop" }, "desktop"), /PROXY_CONFIG/);
});
test("pin tracks desktop transport and survives gateway-only changes", (t) => {
  const s = storeFor(t);
  s.save(proxied, "a".repeat(64));
  s.save({ ...proxied, proxyMode: "desktop" });
  assert.equal(new Store(s.dir).records.get(node.id)?.fingerprint, "a".repeat(64));
  s.save({ ...proxied, proxyMode: "direct" });
  const reloaded = new Store(s.dir).records.get(node.id)!;
  assert.equal(reloaded.fingerprint, undefined);
  assert.equal(proxyMode(reloaded.config), "direct");
  assert.equal(reloaded.config.sshProxyUrl, proxied.sshProxyUrl);
});
test("only the main window can check a saved desktop route by ID", () => {
  validate(false, "checkRoute", { id: node.id });
  assert.throws(() => validate(true, "checkRoute", { id: node.id }));
  for (const extra of ["sshAlias", "proxyMode", "port", "command", "sshProxyUrl"])
    assert.throws(() => validate(false, "checkRoute", { id: node.id, [extra]: "x" }));
});
function mockSsh() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    kill() {
      this.killed = true;
    },
  });
}
test("route checks use the configured desktop SSH channel and three bounded echoes", async () => {
  const child = mockSsh();
  const lines: string[] = [];
  child.stdin.on("data", (chunk) => {
    lines.push(chunk.toString());
    setImmediate(() => child.stdout.write(chunk));
  });
  child.stdin.on("end", () => child.emit("close", 0));
  const pending = probeRoute({ ...proxied, proxyMode: "desktop" }, new AbortController().signal, ((
    _bin: string,
    args: string[],
  ) => {
    assert.ok(args.some((a) => a.startsWith("ProxyCommand=")));
    assert.ok(args.includes("ClearAllForwardings=yes"));
    assert.equal(args.at(-2), node.sshAlias);
    return child;
  }) as any);
  child.stdout.write("VAG_");
  child.stdout.write("READY\r\n");
  assert.ok((await pending) >= 1);
  assert.deepEqual(lines, ["VAG_0\n", "VAG_1\n", "VAG_2\n"]);
});
test("failed, cancelled and stalled probes stop without direct retries or stderr leakage", async () => {
  for (const kind of ["abort", "proxy", "timeout", "output"]) {
    const child = mockSsh(),
      life = new AbortController();
    let launches = 0;
    const result = probeRoute(
      proxied,
      life.signal,
      (() => {
        launches++;
        return child;
      }) as any,
      50,
    );
    if (kind === "abort") life.abort();
    if (kind === "output") child.stdout.write("x".repeat(129));
    if (kind === "proxy") {
      child.stderr.write("synthetic");
      child.emit("close", 1);
    }
    await assert.rejects(result, {
      message: kind === "abort" ? "DISCONNECTED" : kind === "timeout" ? "ROUTE_TIMEOUT" : "SSH_PROXY",
    });
    assert.equal(launches, 1);
    assert.equal(child.killed, true);
  }
});
test("a desktop-only outage does not drop the gateway and a stopped probe cannot publish", async () => {
  const m = new Monitor(
    { ...proxied, proxyMode: "desktop" },
    () => {},
    () => false,
  );
  m.view.state = "online";
  await m.checkRoute(async (n) => {
    throw sshError("failed", n, "desktop");
  });
  assert.equal(m.view.desktopCheck?.status, "failed");
  assert.equal(m.view.state, "online");
  assert.equal(m.view.error, undefined);
  let done!: (ms: number) => void;
  const pending = m.checkRoute(
    async () =>
      new Promise<number>((r) => {
        done = r;
      }),
  );
  await m.checkRoute(async () => assert.fail("duplicate probe"));
  await m.stop();
  await m.checkRoute(async () => 42);
  done(500);
  await pending;
  assert.deepEqual(m.view.desktopCheck, { status: "ok", ms: 42, at: (m.view.desktopCheck as any).at });
  await m.stop();
  assert.equal(m.view.desktopCheck, undefined);
});

const nativeNode = config({ ...node, proxyMode: "vpb" });
function exampleProfile() {
  const certificate = readFileSync("../tests/fixtures/rdp-test-cert.pem", "utf8");
  return {
    server: "192.0.2.2",
    port: 443,
    sshPort: 2222,
    hysteria2: { password: "h".repeat(43), certificate },
    anytls: { password: "a".repeat(48), certificate },
  };
}
test("VPB uses a single pinned outbound and one fixed SSH target per node", () => {
  const p = parseProfile(JSON.stringify(exampleProfile()));
  for (const protocol of ["hysteria2", "anytls"] as const) {
    const c = coreConfig(p, protocol, 44123);
    assert.deepEqual(c.inbounds, [
      { type: "direct", tag: "ssh", listen: "127.0.0.1", listen_port: 44123, network: "tcp" },
    ]);
    assert.equal(c.outbounds.length, 1);
    assert.equal(c.outbounds[0].type, protocol);
    assert.equal(c.outbounds[0].password, p[protocol].password);
    assert.deepEqual(c.outbounds[0].tls.certificate_public_key_sha256, [p[protocol].pin]);
    assert.equal(Buffer.from(p[protocol].pin, "base64").length, 32);
    assert.equal(c.route.rules[0].override_address, "127.0.0.1");
    assert.equal(c.route.rules[0].override_port, 2222);
    assert.equal(c.route.final, "vpb");
    assert.ok(!JSON.stringify(c).includes("insecure"));
  }
});
test("VPB import rejects malformed credentials, wrong destinations and foreign binding", () => {
  const p = exampleProfile();
  for (const bad of [
    { server: "localhost" },
    { server: "127.0.0.1" },
    { server: "::1" },
    { sshPort: -1 },
    { port: "443" },
    { anytls: null },
    { hysteria2: { ...p.hysteria2, password: "" } },
    { anytls: { ...p.anytls, certificate: "bad" } },
  ]) {
    assert.throws(() => parseProfile(JSON.stringify({ ...p, ...bad })), /^Error: VPB_CONFIG$/);
  }
  const unseal = () => JSON.stringify({ id: node.id, alias: node.sshAlias, raw: JSON.stringify(p) });
  assert.equal(openProfile(nativeNode, unseal).port, 443);
  for (const changed of [{ id: "other" }, { sshAlias: "other-server" }])
    assert.throws(() => openProfile({ ...nativeNode, ...changed }, unseal), /VPB_CONFIG/);
  assert.throws(
    () =>
      openProfile(nativeNode, () => {
        throw Error("secret");
      }),
    /^Error: VPB_CONFIG$/,
  );
});
test("renderer cannot supply VPB credentials, binaries or a fallback endpoint", () => {
  for (const key of ["sealedVpb", "server", "password", "binary", "vpbPort", "pin"])
    assert.throws(() => validate(false, "save", { ...nativeNode, [key]: "x" }));
  assert.throws(() => validate(false, "save", { ...node, refreshVpb: true }));
  assert.throws(() => config({ ...nativeNode, vpbProtocol: "direct" }));
  assert.equal(nativeNode.vpbProtocol, "auto");
  const only = config({ ...proxied, proxyMode: "vpb-desktop", vpbProtocol: "anytls" });
  assert.equal(viaProxy(only, "gateway"), false);
  assert.equal(viaProxy(only, "desktop"), true);
  assert.equal(options(only, "gateway").env.VAG_SSH_PROXY, undefined);
  assert.throws(() => options(only, "desktop"), /VPB_CONFIG/);
  assert.throws(() => options({ ...nativeNode, sshProxyUrl: proxied.sshProxyUrl }), /VPB_CONFIG/);
});
test("sealed data stays outside the renderer config and cannot follow another SSH alias", (t) => {
  const s = storeFor(t);
  assert.throws(() => s.save(nativeNode), /VPB_CONFIG/);
  s.save(nativeNode, "b".repeat(64), "YWJj");
  const saved = new Store(s.dir);
  assert.equal(saved.records.get(node.id)?.sealedVpb, "YWJj");
  assert.equal("sealedVpb" in saved.records.get(node.id)!.config, false);
  assert.throws(() => saved.save({ ...nativeNode, sshAlias: "new" }), /VPB_CONFIG/);
  saved.save({ ...nativeNode, proxyMode: "vpb-desktop", vpbProtocol: "anytls" });
  assert.equal(saved.records.get(node.id)?.fingerprint, "b".repeat(64));
  saved.save(nativeNode, undefined, "ZGVm");
  assert.equal(saved.records.get(node.id)?.fingerprint, undefined);
  saved.save(node);
  assert.ok(!readFileSync(saved.path, "utf8").includes("ZGVm"));
});
test("automatic selection tries only the two VPB protocols, manual mode never switches", async () => {
  const signal = new AbortController().signal;
  for (const mode of ["auto", "anytls", "hysteria2"] as const) {
    const tries: string[] = [];
    await assert.rejects(
      selectCore(mode, signal, async (kind) => {
        tries.push(kind);
        throw new Fault("VPB_DOWN");
      }),
      /VPB_DOWN/,
    );
    assert.deepEqual(tries, mode === "auto" ? ["hysteria2", "anytls"] : [mode]);
  }
  let calls = 0;
  await assert.rejects(
    selectCore("auto", signal, async () => {
      calls++;
      throw new Fault("VPB_CORE");
    }),
    /VPB_CORE/,
  );
  assert.equal(calls, 1);
});
test("VPB leases share startup on one node, stay independent across nodes and close once", async () => {
  const active: string[] = [];
  let starts = 0,
    stops = 0;
  const make = () =>
    new VpbPool(
      async () => {
        const port = 12340 + ++starts;
        await delay(5);
        return {
          port,
          kind: "anytls",
          dead: new AbortController().signal,
          close: async () => {
            stops++;
          },
        };
      },
      (p) => active.push(p ?? "off"),
    );
  const a = make(),
    b = make(),
    signal = new AbortController().signal;
  const [x, y, z] = await Promise.all([a.acquire(signal), a.acquire(signal), b.acquire(signal)]);
  assert.notEqual(a.port, b.port);
  assert.equal(starts, 2);
  await Promise.all([x.release(), x.release()]);
  assert.equal(stops, 0);
  await y.release();
  assert.equal(stops, 1);
  assert.throws(() => a.port, /VPB_DOWN/);
  assert.ok(b.port);
  await z.release();
  assert.equal(stops, 2);
  assert.deepEqual(active, ["anytls", "anytls", "off", "off"]);
});
test("cancelled and failed VPB sessions cannot leave a stale local port", async () => {
  let closed = 0;
  const owner = new AbortController(),
    dead = new AbortController();
  const pool = new VpbPool(
    async () => {
      await delay(10);
      return {
        port: 12345,
        kind: "hysteria2",
        dead: dead.signal,
        close: async () => {
          closed++;
        },
      };
    },
    () => {},
  );
  const pending = pool.acquire(owner.signal);
  owner.abort();
  await assert.rejects(pending);
  assert.equal(closed, 1);
  assert.throws(() => pool.port);
  const lease = await pool.acquire(new AbortController().signal);
  dead.abort();
  assert.throws(() => pool.port);
  await lease.release();
  assert.equal(closed, 2);
});

test("VPB install options require explicit consent and are never stored", () => {
  const enabled = { ...nativeNode, installVpb: true };
  assert.deepEqual(setupOptions(validate(false, "save", enabled)), { address: undefined, port: 443 });
  for (const bad of [
    { proxyMode: "direct" },
    { installVpb: 1 },
    { installVpb: undefined, installPort: 443 },
    { installPort: "443" },
    { installPort: 0 },
    { installPort: 65536 },
    { installPort: 1.1 },
    { installSource: "script" },
    ...[
      "10.0.0.1",
      "127.0.0.1",
      "localhost",
      "224.1.2.3",
      "100.100.1.1",
      "::1",
      "8.8.8.8;id",
      "192.168.1.1",
    ].map((installAddress) => ({ installAddress })),
  ]) {
    assert.throws(() => validate(false, "save", { ...enabled, ...bad }));
  }
  assert.deepEqual(config({ ...enabled, installAddress: "8.8.8.8", installPort: 8443 }), nativeNode);
});

test("VPB only sends pinned source after a clean absence, then imports through a fresh read", async () => {
  const calls: string[] = [],
    phases: string[] = [];
  const raw = JSON.stringify(exampleProfile());
  const results = ["VPB_MISSING", "host demo\r\nhostname 8.8.8.8\r\nuser demo", "VPB_INSTALLED", raw];
  const result = await bootstrapVpb(
    nativeNode,
    new AbortController().signal,
    { port: 443 },
    (p) => phases.push(p),
    async (n, _s, kind, script) => {
      calls.push(kind);
      if (kind === "read") assert.ok(script?.includes('payload = ""'));
      if (kind === "install") {
        const encoded = script!.match(/payload = "([a-zA-Z0-9+/=]+)"/)![1];
        const { name, address, port, source } = JSON.parse(Buffer.from(encoded, "base64").toString());
        assert.deepEqual([name, address, port], [n.sshAlias, "8.8.8.8", 443]);
        assert.equal(
          createHash("sha256").update(Buffer.from(source, "base64")).digest("hex"),
          "b522876c93ca848a00b5aa541e41ce2da4b2dc79c4d988c2ee122e4173a0b3c7",
        );
      }
      return results.shift()!;
    },
  );
  assert.equal(result.raw, raw);
  assert.deepEqual(calls, ["read", "host", "install", "read"]);
  assert.deepEqual(phases, ["checking", "installing", "importing"]);
  assert.ok(!installScript("long.alias".repeat(10), "8.8.8.8", 443).includes("long.alias"));
});

test("VPB never installs on existing, stopped, unreadable or ambiguous output", async () => {
  for (const output of [
    "VPB_PARTIAL",
    "VPB_CONFIG",
    "VPB_STOPPED",
    "VPB_SUDO",
    "VPB_PLATFORM",
    "VPB_MISSING\nnoise",
    "",
    JSON.stringify(exampleProfile()),
  ]) {
    const steps: string[] = [];
    const op = bootstrapVpb(
      nativeNode,
      new AbortController().signal,
      { port: 443 },
      undefined,
      async (_n, _s, step) => {
        steps.push(step);
        return output;
      },
    );
    if (/^VPB_[A-Z]+$/.test(output)) await assert.rejects(op, new RegExp(output));
    else assert.equal((await op).raw, output);
    assert.deepEqual(steps, ["read"]);
  }
  await assert.rejects(
    bootstrapVpb(nativeNode, new AbortController().signal, undefined, undefined, async () => "VPB_MISSING"),
    /VPB_MISSING/,
  );
});

test("VPB honors manual address, races and cancellation without repeated installs", async () => {
  for (const answer of ["VPB_EXISTS", "VPB_PORT", "VPB_DIGEST", "VPB_BUSY", "VPB_DOWNLOAD", "unexpected"]) {
    const steps: string[] = [];
    const results = ["VPB_MISSING", answer, "profile"];
    const op = bootstrapVpb(
      nativeNode,
      new AbortController().signal,
      { port: 8443, address: "8.8.8.8" },
      undefined,
      async (_n, _s, step) => {
        steps.push(step);
        return results.shift()!;
      },
    );
    if (answer === "VPB_EXISTS") assert.equal((await op).raw, "profile");
    else await assert.rejects(op, new RegExp(answer === "unexpected" ? "VPB_INSTALL" : answer));
    assert.deepEqual(steps, answer === "VPB_EXISTS" ? ["read", "install", "read"] : ["read", "install"]);
  }
  const ctrl = new AbortController();
  await assert.rejects(
    bootstrapVpb(nativeNode, ctrl.signal, { port: 443 }, undefined, async (_n, _s, step) => {
      assert.equal(step, "read");
      ctrl.abort();
      return "VPB_MISSING";
    }),
    /abort/i,
  );
  await assert.rejects(
    bootstrapVpb(nativeNode, new AbortController().signal, { port: 443 }, undefined, async (_n, _s, step) =>
      step === "read" ? "VPB_MISSING" : "hostname server.test",
    ),
    /VPB_ADDRESS/,
  );
});

import { verifyHost, hostFingerprint } from "../electron/host-trust";
import { setTrustRoot, trustFile } from "../electron/tunnel";
const explicit = { ...node, sshAlias: "host.example", sshUser: "ubuntu", sshPort: 2222 };
test("direct nodes validate endpoint, identity and IPC while retaining legacy aliases", () => {
  assert.deepEqual(config(explicit), explicit);
  for (const diff of [
    { sshPort: 0 },
    { sshPort: 65536 },
    { sshPort: "22" },
    { sshUser: "-o" },
    { sshUser: "root@user" },
    { sshAlias: "bad;cmd" },
    { sshAlias: "a b" },
    { sshAlias: "256.1.1.1" },
    { identityFile: "relative" },
    { identityFile: join(tmpdir(), "test.pub") },
    { identityFile: "//share/key" },
  ])
    assert.throws(() => config({ ...explicit, ...diff }));
  assert.throws(() => config({ ...node, sshPort: 22 }));
  assert.throws(() => validate(false, "save", { ...explicit, password: "secret" }));
  assert.throws(() => validate(false, "pickIdentity", { path: "x" }));
  assert.throws(() => validate(true, "pickIdentity", {}));
  assert.ok(options(node).args[1].endsWith("config"));
});
test("explicit connections isolate config, host records and discovery credentials", (t) => {
  const s = storeFor(t);
  setTrustRoot(s.dir);
  const identityFile = join(s.dir, "my key");
  writeFileSync(identityFile, "dummy");
  const n = { ...explicit, identityFile };
  const args = options(n).args;
  assert.deepEqual(args.slice(0, 2), ["-F", "none"]);
  for (const value of ["ubuntu", "2222", "IdentitiesOnly=yes", identityFile, "StrictHostKeyChecking=yes"])
    assert.ok(args.includes(value));
  assert.notEqual(trustFile(n), trustFile({ ...n, sshPort: 22 }));
  const probe = options(n, "gateway", join(s.dir, "test")).args;
  assert.ok(
    !probe.includes(identityFile) &&
      probe.includes("PubkeyAuthentication=no") &&
      probe.includes("IdentityAgent=none"),
  );
  assert.throws(() => options({ ...n, identityFile: join(s.dir, "missing") }), /SSH_IDENTITY/);
});
test("first contact requires confirmation and reconnects enforce the pinned key", async (t) => {
  const s = storeFor(t);
  setTrustRoot(s.dir);
  const sig = new AbortController().signal;
  const key = Buffer.concat([
    Buffer.from([0, 0, 0, 11]),
    Buffer.from("ssh-ed25519"),
    Buffer.from([0, 0, 0, 32]),
    Buffer.alloc(32, 1),
  ]);
  const line = "[host.example]:2222 ssh-ed25519 " + key.toString("base64");
  assert.throws(() => hostFingerprint(line + "\n" + line));
  let logins = 0,
    probes = 0;
  const run = async (_n: unknown, _s: AbortSignal, temp?: string) => {
    if (temp) {
      probes++;
      writeFileSync(temp, line);
    } else logins++;
  };
  await assert.rejects(
    verifyHost(explicit, sig, async () => false, run),
    /DECLINED/,
  );
  assert.equal(logins, 0);
  assert.deepEqual(readdirSync(s.dir), ["nodes.json"]);
  await verifyHost(
    explicit,
    sig,
    async (fp) =>
      fp.endsWith(
        "SHA256:" +
          createHash("sha256").update(key).digest("base64url").replace(/-/g, "+").replace(/_/g, "/"),
      ),
    run,
  );
  await verifyHost(explicit, sig, async () => assert.fail("unexpected prompt"), run);
  assert.deepEqual([logins, probes], [2, 2]);
  await assert.rejects(
    verifyHost(
      explicit,
      sig,
      async () => true,
      async () => {
        throw new Fault("HOST_KEY");
      },
    ),
    /HOST_KEY/,
  );
  assert.equal(readFileSync(trustFile(explicit), "utf8").trim(), line);
});
test("endpoint changes invalidate prior desktop trust and VPB bindings", (t) => {
  const s = storeFor(t);
  s.save(explicit, "b".repeat(64));
  s.save({ ...explicit, sshPort: 22 });
  assert.equal(s.records.get(node.id)?.fingerprint, undefined);
  const v = config({ ...explicit, proxyMode: "vpb" });
  s.save(v, undefined, "YWJj");
  assert.deepEqual(new Store(s.dir).records.get(node.id)?.config, v);
  for (const diff of [{ sshUser: "admin" }, { sshPort: 22 }, { identityFile: join(tmpdir(), "another") }])
    assert.throws(() => s.save({ ...v, ...diff }), /VPB_CONFIG/);
});

import { deployNode, inventory, setupScript, validatePlan } from "../electron/initialize";
import type { Inventory } from "../shared";
import { gunzipSync } from "node:zlib";
const blank: Inventory = {
  gateway: "missing",
  desktop: "missing",
  account: "missing",
  vpb: "missing",
  ubuntu: "24.04",
  sudo: true,
  swap: false,
  supported: true,
  memory: 2048,
  disk: 15000,
};
const full = { gateway: true, desktop: true, account: true, vpb: true };
test("initialization IPC is restricted to component flags on saved nodes", () => {
  validate(false, "inspectNode", { id: "one" });
  validate(false, "deployNode", { id: "one", ...full });
  for (const a of [
    { script: "echo" },
    { gateway: "true" },
    { id: "-bad" },
    { sshAlias: "foo" },
    { gateway: false, desktop: false, account: false, vpb: false },
  ])
    assert.throws(() => validate(false, "deployNode", { id: "one", ...full, ...a }));
  assert.throws(() => validate(true, "deployNode", { id: "one", ...full }));
  assert.throws(() => validate(false, "inspectNode", { id: "one", ...full }));
  assert.deepEqual(inventory(JSON.stringify({ ...blank, secret: "redacted" })), blank);
  for (const bad of [{ sudo: 1 }, { gateway: "unknown" }, { ubuntu: "shell" }, { disk: -1 }])
    assert.throws(() => inventory(JSON.stringify({ ...blank, ...bad })), /DEPLOY_CHECK/);
});
test("initialization stages the actual gateway and script only on gateway installation", () => {
  const script = setupScript("gateway");
  const payload = script.match(/PAYLOAD = "([A-Za-z0-9+/=]+)"/)![1];
  const data = JSON.parse(Buffer.from(payload, "base64").toString());
  for (const file of ["dist/vag.mjs", "scripts/install.sh"]) {
    const [content, hash] = data[file];
    const plain = gunzipSync(Buffer.from(content, "base64"));
    assert.equal(createHash("sha256").update(plain).digest("hex"), hash);
    assert.equal(plain.toString(), readFileSync("../" + file, "utf8").replace(/\r\n/g, "\n"));
  }
  for (const step of ["inspect", "desktop", "account"] as const)
    assert.ok(setupScript(step).includes('PAYLOAD = ""'));
});
test("initialization blocks existing deployments, conflicts and unmet dependencies", () => {
  for (const diff of [
    { gateway: "ready" },
    { vpb: "blocked" },
    { desktop: "blocked" },
    { account: "ready" },
    { supported: false },
    { disk: 1024 },
    { sudo: false },
  ])
    assert.throws(() => validatePlan(node, { ...blank, ...diff } as Inventory, full));
  assert.throws(() => validatePlan(node, blank, { ...full, gateway: false }));
  assert.throws(() => validatePlan(node, blank, { ...full, desktop: false }));
  assert.throws(() => validatePlan(nativeNode, blank, full));
  validatePlan(node, { ...blank, gateway: "ready" }, { ...full, gateway: false });
});
test("fresh initialization verifies all steps and reuses ready components on retry", async () => {
  const steps: string[] = [];
  const state = { ...blank };
  const api = {
    inspectNode: async () => ({ ...state }),
    remote: async (_n: unknown, _s: unknown, k: "inspect" | "gateway" | "desktop" | "account") => {
      if (k === "inspect") throw Error();
      steps.push(k);
      if (k === "desktop" && steps.length === 2) throw new Fault("DEPLOY_DESKTOP");
      state[k] = "ready";
      return k === "desktop" ? "APT_OK" : "OK";
    },
    accelerate: async () => {
      steps.push("vpb");
      state.vpb = "ready";
    },
    verify: async () => {
      steps.push("verify");
    },
  };
  const signal = new AbortController().signal;
  await assert.rejects(
    deployNode(node, signal, full, () => {}, api),
    /DEPLOY_DESKTOP/,
  );
  assert.deepEqual(steps, ["gateway", "desktop"]);
  await assert.rejects(
    deployNode(node, signal, full, () => {}, api),
    /DEPLOY_CONFLICT/,
  );
  const result = await deployNode(node, signal, { ...full, gateway: false }, () => {}, api);
  assert.equal(result.account, "ready");
  assert.deepEqual(steps, ["gateway", "desktop", "desktop", "verify", "account", "vpb", "verify"]);
});
test("initialization rejects unexpected output, incomplete verification and cancellation", async () => {
  const signal = new AbortController();
  const plan = { ...full, desktop: false, account: false, vpb: false };
  const api = {
    inspectNode: async () => blank,
    remote: async () => "secret",
    accelerate: async () => {},
    verify: async () => {},
  };
  await assert.rejects(
    deployNode(node, signal.signal, plan, () => {}, api),
    /^Error: DEPLOY_FAILED$/,
  );
  api.remote = async () => "OK";
  await assert.rejects(
    deployNode(node, signal.signal, plan, () => {}, api),
    /DEPLOY_FAILED/,
  );
  await assert.rejects(
    deployNode(node, signal.signal, plan, () => signal.abort(), api),
    /abort/i,
  );
});

import { generateKey } from "../electron/keypair";
import { execFileSync } from "node:child_process";
test("key IPC accepts a short name only, never a path or executable", () => {
  for (const op of ["generateKey", "showPublicKey", "copyPublicKey"]) {
    validate(false, op, { name: "VPS-4" });
    assert.throws(() => validate(true, op, { name: "VPS-4" }));
    for (const name of ["", "..", "a.pub", "a/b", "a\\b", "-f", "a;echo", "a ".repeat(8), "A".repeat(49)])
      assert.throws(() => validate(false, op, { name }));
    assert.throws(() => validate(false, op, { name: "test", path: "x" }));
  }
});
test("OpenSSH key pair matches, never overwrites either file and leaves no staging directory", async (t) => {
  const s = storeFor(t);
  const dir = join(s.dir, "test home", ".ssh");
  const pair = await generateKey("VPS-4", dir);
  const tool =
    process.platform === "win32"
      ? join(process.env.SystemRoot!, "System32/OpenSSH/ssh-keygen.exe")
      : "/usr/bin/ssh-keygen";
  const pub = readFileSync(pair.path + ".pub", "utf8").trim();
  assert.equal(pair.publicKey, pub);
  assert.equal(
    execFileSync(tool, ["-y", "-f", pair.path], { encoding: "utf8", windowsHide: true }).trim().split(" ")[1],
    pub.split(" ")[1],
  );
  assert.ok(
    execFileSync(tool, ["-lf", pair.path + ".pub"], { encoding: "utf8", windowsHide: true }).includes(
      pair.fingerprint,
    ),
  );
  assert.ok(!JSON.stringify(pair).includes("PRIVATE KEY"));
  await assert.rejects(generateKey("VPS-4", dir), /KEY_EXISTS/);
  writeFileSync(join(dir, "id_ed25519_other.pub"), "keep");
  await assert.rejects(generateKey("other", dir), /KEY_EXISTS/);
  assert.deepEqual(
    readdirSync(dir).sort(),
    ["id_ed25519_VPS-4", "id_ed25519_VPS-4.pub", "id_ed25519_other.pub"].sort(),
  );
  assert.equal(readFileSync(pair.path + ".pub", "utf8").trim(), pub);
});

import { latest, bundled, newer, releaseLookup, download } from "../electron/vpb-release";
import { manageVpb } from "../electron/vpb-bootstrap";
const stableSource = Buffer.concat([bundled.source, Buffer.from("\n# VAG-VPB-1 v1.2.3\n")]);
const stableHash = createHash("sha256").update(stableSource).digest("hex");
const releaseFixture = {
  tag_name: "v1.2.3",
  draft: false,
  prerelease: false,
  assets: [
    {
      name: "vpb-vag-v1.py",
      state: "uploaded",
      size: stableSource.length,
      digest: "sha256:" + stableHash,
      browser_download_url:
        "https://github.com/rinneditor/VPS-Proxy-Bundle/releases/download/v1.2.3/vpb-vag-v1.py",
    },
  ],
};
const testRelease = (meta: unknown = releaseFixture, data = stableSource) =>
  latest(new AbortController().signal, async (url) =>
    String(url).includes("api.github.com") ? Response.json(meta) : new Response(data),
  );
test("VPB stable release checks source, digest and semantic version", async () => {
  const result = await testRelease();
  assert.equal(result.kind, "stable");
  assert.equal(result.digest, stableHash);
  assert.ok(newer("v1.10.0", "v1.9.9"));
  assert.ok(!newer("v2.0.0", "v2.0.0"));
  assert.ok(!newer("v1.0.0", "v1.0.1"));
  for (const override of [
    { tag_name: "v1.2.3-beta" },
    { draft: true },
    { prerelease: true },
    { assets: [] },
    { assets: [{ ...releaseFixture.assets[0], browser_download_url: "https://example.com/inject" }] },
  ])
    await assert.rejects(testRelease({ ...releaseFixture, ...override }), /VPB_RELEASE/);
  await assert.rejects(testRelease(releaseFixture, Buffer.from("bad")), /VPB_DIGEST/);
});
test("no release or network failure uses bundled installer, cancellation never installs", async () => {
  const controller = new AbortController();
  for (const code of [404, 503, 429]) {
    const result = await latest(controller.signal, async () => new Response(null, { status: code }));
    assert.equal(result.kind, code === 404 ? "none" : "offline");
    assert.equal(result.digest, bundled.digest);
  }
  controller.abort();
  await assert.rejects(
    latest(controller.signal, async () => {
      throw Error();
    }),
    /abort/i,
  );
});
test("VPB checks cache metadata only, honor refresh and retry network failures", async () => {
  let calls = 0, time = 0;
  const signal = new AbortController().signal;
  const lookup = releaseLookup(async (url, init) => {
    assert.match(String(url), /^https:\/\/api[.]github[.]com\//);
    assert.equal(init?.credentials, "omit");
    calls++;
    return calls === 1 ? new Response(null, { status: 503 }) : Response.json(releaseFixture);
  }, () => time);
  assert.equal((await lookup(signal)).kind, "offline");
  assert.equal((await lookup(signal)).kind, "stable");
  assert.equal((await lookup(signal)).version, "v1.2.3");
  assert.equal(calls, 2);
  time += 300001;
  await lookup(signal);
  await lookup(signal, true);
  assert.equal(calls, 4);
  await assert.rejects(lookup(AbortSignal.abort()), /abort/i);
});
test("VPB permits one GitHub asset redirect and rejects a different host", async () => {
  const signal = new AbortController().signal;
  const asset = await releaseLookup(async () => Response.json(releaseFixture))(signal);
  assert.ok(asset.kind === "stable");
  const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
  await assert.rejects(download(asset, signal, async () => redirect("https://example.org/test")), /VPB_RELEASE/);
  const url = "https://release-assets.githubusercontent.com/signed";
  const result = await download(asset, signal, async input =>
    input === url ? new Response(stableSource) : redirect(url));
  assert.equal(result.digest, stableHash);
  assert.doesNotThrow(() => validate(false, "checkVpb", { id: "one", refresh: true }));
  assert.throws(() => validate(false, "checkVpb", { id: "one", refresh: "yes" }));
});
test("VPB upgrades require confirmation and re-read the installed hash", async () => {
  const signal = new AbortController().signal;
  let downloads = 0;
  const lookup = releaseLookup(async () => Response.json(releaseFixture));
  const fetchScript: typeof download = (asset, s) => download(asset, s, async () => {
    downloads++;
    return new Response(stableSource);
  });
  let writes = 0;
  const execute = async (_n: unknown, _s: unknown, kind: string, script?: string) => {
    if (kind === "read")
      return JSON.stringify(
        writes ? { version: "v1.2.3", digest: stableHash } : { version: "builtin", digest: bundled.digest },
      );
    writes++;
    assert.ok(script?.includes('DIGEST = "' + stableHash + '"'));
    return "VPB_UPGRADED";
  };
  assert.equal((await manageVpb(node, signal, undefined, execute, lookup, fetchScript)).canUpgrade, true);
  await assert.rejects(
    manageVpb(
      node,
      signal,
      async () => false,
      execute,
      lookup, fetchScript,
    ),
    /DECLINED/,
  );
  assert.equal(writes, 0);
  assert.equal(downloads, 0);
  assert.equal(
    (
      await manageVpb(
        node,
        signal,
        async () => true,
        execute,
        lookup, fetchScript,
      )
    ).current,
    "v1.2.3",
  );
  await assert.rejects(
    manageVpb(
      node,
      signal,
      async () => true,
      execute,
      lookup, fetchScript,
    ),
    /VPB_CHANGED/,
  );
  assert.equal(writes, 1);
  assert.equal(downloads, 1);
  for (const op of ["checkVpb", "upgradeVpb"]) {
    assert.throws(() => validate(true, op, { id: "one" }));
    assert.throws(() => validate(false, op, { id: "one", source: "script" }));
  }
});

import { desktopRelease, stageInstaller } from "../electron/updater";
test("desktop updates accept only newer stable installers from the fixed repository", () => {
  const asset = { name: "VAG-Desktop-Setup-1.10.0.exe", size: 4, digest: "sha256:" + "a".repeat(64) };
  const release = { tag_name: "v1.10.0", draft: false, prerelease: false, assets: [asset] };
  assert.equal(desktopRelease("1.9.9", release)?.url,
    "https://github.com/rinneditor/VPS-Agent-Gateway/releases/download/v1.10.0/" + asset.name);
  assert.equal(desktopRelease("1.10.0", release), undefined);
  assert.equal(desktopRelease("2.0.0", release), undefined);
  assert.throws(() => desktopRelease("1.0.0", { ...release, prerelease: true }));
  assert.throws(() => desktopRelease("1.0.0", { ...release, assets: [{ ...asset, digest: "" }] }));
  assert.throws(() => desktopRelease("1.0.0", { ...release, tag_name: "../bad" }));
  assert.throws(() => validate(true, "checkDesktopUpdate", {}));
  assert.throws(() => validate(false, "checkDesktopUpdate", { url: "bad" }));
  assert.deepEqual(validate(false, "checkDesktopUpdate", {}), {});
});
test("installer is staged only after exact size and SHA-256 verification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vag-update-test-"));
  try {
    const expected = { size: 4, hash: createHash("sha256").update("test").digest("hex") };
    for (const data of ["abc", "testx", "fake"]) {
      await assert.rejects(stageInstaller(dir, new Response(data), expected, () => {}));
      assert.deepEqual(readdirSync(dir), []);
    }
    const exe = await stageInstaller(dir, new Response("test"), expected, () => {});
    assert.equal(readFileSync(exe, "utf8"), "test");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("desktop availability survives restart without a certificate and follows the SSH target", (t) => {
  const store = storeFor(t);
  const read = () => new Store(store.dir).records.get(node.id);
  store.rememberDesktop(node.id, true);
  assert.equal(read()?.desktopInstalled, true);
  assert.equal(read()?.fingerprint, undefined);
  store.save({ ...node, name: "Renamed" });
  assert.equal(read()?.desktopInstalled, true);
  store.save(node, "a".repeat(64));
  store.rememberDesktop(node.id, false);
  assert.equal(read()?.desktopInstalled, false);
  assert.equal(read()?.fingerprint, "a".repeat(64));
  store.save({ ...node, sshAlias: "other" });
  assert.equal(read()?.desktopInstalled, undefined);
  assert.equal(read()?.fingerprint, undefined);
});

test("desktop discovery coalesces, closes its tunnel and never guesses on failure", async () => {
  for (const status of ["ready", "unconfigured", "stopped", "offline"]) {
    let opened = 0, closed = 0;
    const m = new Monitor(node, () => {}, () => true,
      async (_node, dest, signal) => {
        assert.equal(dest, 8000);
        opened++;
        return { port: 12345, signal, async close() { closed++; } };
      },
      () => ({
        async refresh() { if (status === "offline") throw Error("offline"); },
        async request() { return { desktop: { status, installed: true, ready: true, protocol: "rdp",
          port: 3389, listenHost: "127.0.0.1", certificateFingerprint: "a".repeat(64) } }; },
      }) as unknown as Gateway);
    await Promise.all([m.discoverDesktop(), m.discoverDesktop()]);
    assert.equal(m.view.desktopAvailable, status === "offline" ? undefined : status === "ready");
    assert.equal(m.view.state, "offline");
    assert.equal(opened, 1);
    assert.equal(closed, 1);
    if (status !== "offline") await m.discoverDesktop();
    assert.equal(opened, 1);
  }
});

test("a missing gateway endpoint pauses reconnect attempts", async () => {
  let closed = false;
  const m = new Monitor(node, () => {}, () => true,
    async (_node, _dest, signal) => ({ port: 12345, signal, async close() {} }),
    (_node, pipe) => ({
      signal: pipe.signal,
      async refresh() {},
      async request() { throw new VagClientError(404, "NOT_FOUND", ""); },
      async close() { closed = true; },
    }) as unknown as Gateway);
  await assert.rejects(m.connect(), VagClientError);
  assert.equal(m.view.state, "paused");
  assert.equal(m.view.error, "GATEWAY_API_MISSING");
  assert.ok(closed);
  await m.stop();
});

import { manageGateway } from "../electron/initialize";
test("gateway updater confirms only a newer bundled version and passes the expected version", async () => {
  const signal = new AbortController().signal;
  const calls: string[] = [];
  const run = async (_n: unknown, _s: unknown, step: string, expected?: string) => {
    calls.push(step);
    if (step === "version") return "0.1.0";
    assert.equal(expected, "0.1.0");
    return "OK";
  };
  const info = await manageGateway(node, signal, undefined, run);
  assert.ok(info.canUpgrade);
  await assert.rejects(manageGateway(node, signal, async () => false, run), /DECLINED/);
  assert.deepEqual(calls, ["version", "version"]);
  const result = await manageGateway(node, signal, async () => true, run);
  assert.equal(result.current, info.latest);
  assert.equal(result.canUpgrade, false);
  assert.equal(calls.at(-1), "upgrade");
  await assert.rejects(manageGateway(node, signal, async () => true, async () => "999.0.0"), /DEPLOY_CONFLICT/);
  assert.throws(() => setupScript("upgrade", "invalid"), /DEPLOY_CONFLICT/);
  for (const op of ["checkGateway", "upgradeGateway"]) {
    assert.deepEqual(validate(false, op, { id: node.id }), { id: node.id });
    assert.throws(() => validate(false, op, { id: node.id, version: "2.0.0" }));
    assert.throws(() => validate(true, op, { id: node.id }));
  }
});

import { manageRemoteDesktop } from "../electron/initialize";
test("desktop updates confirm an exact package plan and reread installed versions", async () => {
  const signal = new AbortController().signal;
  let installed = false;
  const digest = "a".repeat(64);
  const execute = async (_n: unknown, _s: unknown, step: string, expected?: string) => {
    if (step === "desktopVersions") return JSON.stringify({ digest, packages: {
      xrdp: [installed ? "2" : "1", "2"], "xfce4-session": ["4.18", "4.18"], xorgxrdp: ["1", "1"],
    } });
    assert.equal(step, "desktopUpgrade");
    assert.equal(expected, digest);
    installed = true;
    return "OK";
  };
  await assert.rejects(manageRemoteDesktop(node, signal, async () => false, execute), /DECLINED/);
  assert.equal(installed, false);
  const result = await manageRemoteDesktop(node, signal, async changes => {
    assert.deepEqual(changes, ["xrdp  1 → 2"]);
    return true;
  }, execute);
  assert.equal(result.canUpgrade, false);
  assert.ok(result.current.includes("xrdp 2"));
  for (const op of ["checkRemoteDesktop", "upgradeRemoteDesktop"]) {
    assert.throws(() => validate(true, op, { id: node.id }));
    assert.throws(() => validate(false, op, { id: node.id, packages: ["other"] }));
  }
});

test("update download reports actual bytes before verification and removes cancelled partials", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vag-progress-"));
  const asset = { size: 4, hash: createHash("sha256").update("test").digest("hex") };
  try {
    for (const op of ["downloadDesktopUpdate", "cancelDesktopUpdate"]) {
      assert.deepEqual(validate(false, op, {}), {});
      assert.throws(() => validate(true, op, {}));
      assert.throws(() => validate(false, op, { url: "bad" }));
    }
    await assert.rejects(stageInstaller(dir, new Response("test"), asset, () => { throw Error("cancel"); }), /cancel/);
    assert.deepEqual(readdirSync(dir), []);
    const events: (number | string)[] = [];
    const stream = new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode("t"));
      c.enqueue(new TextEncoder().encode("est"));
      c.close();
    } });
    await stageInstaller(dir, new Response(stream), asset, p => events.push(p), () => events.push("verify"));
    assert.deepEqual(events, [0.25, 1, "verify"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("API roles are CLI-scoped, binding-checked and never treated as browser login", () => {
  const args = { id: node.id, baseUrl: "http://127.0.0.1:49293/v1", apiKey: "fixture", model: "demo" };
  for (const op of ["apiModels", "apiTest", "apiCreate", "apiUpdate"]) {
    const input = op === "apiCreate" ? { ...args, profile: "api-test" } : op === "apiUpdate"
      ? { ...args, profile: "api-test", instanceId: "instance", revision: "revision" } : args;
    assert.deepEqual(validate(false, op, input), input);
    assert.throws(() => validate(true, op, input));
    assert.throws(() => validate(false, op, { ...input, apiKey: "bad\nkey" }));
    assert.throws(() => validate(false, op, { ...input, extra: true }));
  }
  const bound = { id: node.id, cli: "claude-code", profile: "api-test", baseUrl: args.baseUrl, model: args.model,
    instanceId: "instance", revision: "revision" };
  assert.deepEqual(validate(false, "apiModels", bound), bound);
  assert.deepEqual(validate(false, "apiTest", bound), bound);
  const deleted = { id: node.id, profile: "api-test", instanceId: "instance", revision: "revision", confirmation: "api-test" };
  assert.deepEqual(validate(false, "apiDelete", deleted), deleted);
  assert.throws(() => validate(false, "apiDelete", { ...deleted, confirmation: "wrong" }));
  assert.throws(() => validate(false, "apiDelete", { ...deleted, revision: undefined }));
});

import { manageAgents, parseAgents, setupScript as agentSetup } from "../electron/initialize";
test("agent CLI installs bind the selected CLI and version to a confirmed plan", async () => {
  const signal = new AbortController().signal;
  const rows = [
    { cli: "codex", current: "0.9.0", latest: "0.10.0", managed: true, wrapped: true },
    { cli: "claude-code", current: "", latest: "2.0.1", managed: true },
    { cli: "antigravity", current: "1.2.3", latest: "1.2.4", managed: false },
  ];
  let writes = 0;
  const execute = async (_n: unknown, _s: unknown, step: string, plan = "") => {
    if (step === "cliStatus") return JSON.stringify(rows);
    assert.equal(step, "cliInstall");
    const item = parseAgents(plan)[0]!;
    assert.ok(agentSetup("cliInstall", plan).includes('cli_main(step, "' + item.cli + '", "' + item.current + '", "' + item.latest + '")'));
    rows.find(row => row.cli === item.cli)!.current = item.latest;
    writes++;
    return "OK";
  };
  await assert.rejects(manageAgents(node, signal, "codex", async () => false, execute), /DECLINED/);
  await assert.rejects(manageAgents(node, signal, "antigravity", async () => true, execute), /CLI_CHANGED/);
  assert.equal(writes, 0);
  await manageAgents(node, signal, "codex", async () => true, execute);
  await manageAgents(node, signal, "claude-code", async () => true, execute);
  assert.equal(writes, 2);
  await assert.rejects(manageAgents(node, signal, "codex", async () => true, execute), /CLI_CHANGED/);
  assert.throws(() => validate(true, "installAgent", { id: node.id, cli: "codex" }));
  assert.throws(() => validate(false, "installAgent", { id: node.id, cli: "other" }));
  assert.throws(() => validate(false, "installAgent", { id: node.id, cli: "codex", command: "other" }));
  assert.throws(() => parseAgents(JSON.stringify([{ ...rows[0], latest: "2.0.0;bad" }])));
});

import { parseConnection, timedCopy } from "../electron/connection";
test("connection info resolves SSH fields and detects jump hosts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vag-key-"));
  try {
    const key = join(dir, "test key");
    writeFileSync(key, "fixture");
    const info = await parseConnection("hostname host.test\r\nuser guest\r\nport 2222\r\nidentityfile " + key + "\r\nproxyjump relay");
    assert.equal(info.identityFile, key);
    assert.equal(info.port, 2222);
    assert.equal(info.username, "guest");
    assert.equal(info.customRoute, true);
  } finally { rmSync(dir, { recursive: true }); }
});
test("clipboard expiry preserves later content and limits token IPC", async () => {
  let value = "";
  const copy = timedCopy({ async writeText(text) { value = text; }, readText: async () => value, clear() { value = ""; } });
  await copy.copy("fixture");
  value = "new text";
  await copy.clear();
  assert.equal(value, "new text");
  await copy.copy("fixture");
  await copy.clear();
  assert.equal(value, "");
  assert.throws(() => validate(false, "revealToken", { id: "one" }), /DENIED/);
  for (const op of ["copyToken", "importCoWork", "connectionInfo"]) {
    validate(false, op, { id: "one" });
    assert.throws(() => validate(true, op, { id: "one" }));
    assert.throws(() => validate(false, op, { id: "one", token: "fixture" }));
  }
  assert.throws(() => validate(false, "copyConnection", { id: "one", field: "token" }));
});
