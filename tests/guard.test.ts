import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { assertLoopbackHost, AuthGuard, buildCleanChildEnv, DEFAULT_GUARD, GatewayError,
  ProfileConcurrencyGuard, redactSecrets, sanitizeLocalPaths, stripImageMetadata, validateMcpBridgeUrl } from "../src/security/guard.js";
import { decodeRunImage } from "../src/security/images.js";
import { png, withPngMetadata } from "./fixtures.js";

test("only loopback hosts are accepted", () => {
  for (const host of ["127.0.0.1", "::1", "localhost"]) assert.doesNotThrow(() => assertLoopbackHost(host));
  for (const host of ["0.0.0.0", "::", "192.168.1.10", "127.0.0.2", "localhost."]) {
    assert.throws(() => assertLoopbackHost(host), { code: "LOOPBACK_REQUIRED" });
  }
});

test("authentication limits consecutive failures and resets after the window", () => {
  let now = 1000;
  const guard = new AuthGuard("stage1-valid-token", 5, 60000, () => now);
  assert.throws(() => guard.check(undefined, "127.0.0.1"), { status: 401 });
  guard.check("bearer stage1-valid-token", "127.0.0.1");
  for (let i = 0; i < 4; i++) assert.throws(() => guard.check("Bearer bad", "127.0.0.1"), { status: 401 });
  assert.throws(() => guard.check("Bearer bad", "127.0.0.1"), { status: 429, retryAfter: 60 });
  assert.throws(() => guard.check("Bearer stage1-valid-token", "127.0.0.1"), { status: 429 });
  now += 60000;
  guard.check("Bearer stage1-valid-token", "127.0.0.1");
});

test("child environment is a whitelist even when the parent contains credentials and SSH metadata", () => {
  const contaminants = ["SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY",
    "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "VAG_TOKEN"];
  const original = new Map(contaminants.map((name) => [name, process.env[name]]));
  try {
    for (const name of contaminants) process.env[name] = "test-unsafe-parent-value";
    const home = join(process.cwd(), "fake-profile", "home");
    const env = buildCleanChildEnv({ home, timezone: "Asia/Shanghai", user: "agent" });
    for (const name of contaminants) assert.equal(Object.hasOwn(env, name), false, name);
    assert.equal(env.HOME, home);
    assert.equal(env.XDG_CONFIG_HOME, join(home, ".config"));
    assert.equal(env.XDG_DATA_HOME, join(home, ".local", "share"));
    assert.equal(env.XDG_CACHE_HOME, join(home, ".cache"));
    assert.equal(env.CLAUDE_CONFIG_DIR, join(home, ".claude"));
    assert.equal(env.CODEX_HOME, join(home, ".codex"));
    assert.equal(env.LANG, "en_US.UTF-8");
    assert.equal(env.TZ, "Asia/Shanghai");
  } finally {
    for (const [name, value] of original) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("MCP validates exact IPv4 text, HTTP, explicit dedicated ports and no user info", () => {
  for (const port of [19000, 19999]) {
    const url = "http://127.0.0.1:" + port + "/mcp?slot=1";
    assert.equal(validateMcpBridgeUrl(url).href, url);
  }
  for (const url of ["http://127.0.0.1/mcp", ...[8000, 6901, 9222, 22, 18999, 20000].map(
    (port) => "http://127.0.0.1:" + port + "/mcp"), "https://127.0.0.1:19000/mcp",
    "http://localhost:19000/mcp", "http://[::1]:19000", "http://example.test:19000/mcp",
    "http://user:pw@127.0.0.1:19000/mcp", "http://127.0.0.1:19000\\@example.test",
    "http://0x7f000001:19000/mcp", "http://127.1:19000/mcp", "http://127.000.0.1:19000/mcp"]) {
    assert.throws(() => validateMcpBridgeUrl(url), { status: 403, code: "BRIDGE_URL_FORBIDDEN" }, url);
  }
});

test("local paths can be sanitized or rejected and secrets are scrubbed", () => {
  const line = 'Open C:\\Users\\alice\\proj and /Users/bob/proj, then "F:\\Team Files\\test one".';
  assert.equal(sanitizeLocalPaths(line),
    'Open /workspace/[redacted] and /workspace/[redacted], then "/workspace/[redacted]".');
  assert.throws(() => sanitizeLocalPaths(line, "reject"), { code: "LOCAL_PATH_FORBIDDEN" });
  assert.equal(sanitizeLocalPaths("https://example.test/Users/bob/path"), "https://example.test/Users/bob/path");
  const secret = redactSecrets("Bearer hidden https://auth.example/?code=oauth-123 & sk-key aBcDeFgHiJkLmNoPqRsTuVwXyZ");
  assert.equal(secret, "Bearer [redacted] https://auth.example/?code=[redacted] & [redacted] [redacted]");
});

test("PNG metadata is stripped while original image chunks survive byte for byte", () => {
  for (const type of ["tEXt", "zTXt", "iTXt", "eXIf", "tIME"]) {
    assert.deepEqual(stripImageMetadata("image/png", withPngMetadata(type, "private")), png);
  }
  assert.throws(() => stripImageMetadata("image/png", png.subarray(0, -1)), { code: "INVALID_IMAGE" });
  assert.throws(() => decodeRunImage({ mediaType: "image/png", dataBase64: "a".repeat(8) }, 5),
    { status: 413, code: "IMAGE_TOO_LARGE" });
});

function jpegSegment(marker: number, content: Buffer): Buffer {
  const head = Buffer.from([0xff, marker, 0, content.length + 2]);
  return Buffer.concat([head, content]);
}

test("JPEG APP1–APP15 and COM are removed even between scans", () => {
  const head = Buffer.from([0xff, 0xd8]);
  const app0 = jpegSegment(0xe0, Buffer.from("JFIF\0"));
  const scan = jpegSegment(0xda, Buffer.from([1, 1, 0, 0, 63, 0]));
  const pixels = Buffer.from([42, 0xff, 0x00, 0xff, 0xd0, 2]);
  const end = Buffer.from([0xff, 0xd9]);
  const jpeg = Buffer.concat([head, app0, jpegSegment(0xe1, Buffer.from("Exif")),
    scan, pixels, jpegSegment(0xfe, Buffer.from("comment")), jpegSegment(0xef, Buffer.from("app15")), scan, pixels, end]);
  assert.deepEqual(stripImageMetadata("image/jpeg", jpeg), Buffer.concat([head, app0, scan, pixels, scan, pixels, end]));
  assert.throws(() => stripImageMetadata("image/jpeg", jpeg.subarray(0, -1)), { code: "INVALID_IMAGE" });
});

function webChunk(type: string, bytes: Buffer): Buffer {
  const chunk = Buffer.alloc(8 + bytes.length + bytes.length % 2);
  chunk.write(type);
  chunk.writeUInt32LE(bytes.length, 4);
  bytes.copy(chunk, 8);
  return chunk;
}

test("WebP strips EXIF and XMP, clears feature bits and rewrites RIFF size", () => {
  const extended = webChunk("VP8X", Buffer.from([0x2c, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
  const pixels = webChunk("VP8L", Buffer.from([0x2f, 0, 0, 0, 0]));
  const image = Buffer.concat([Buffer.from("RIFF0000WEBP"), extended,
    webChunk("EXIF", Buffer.from("private")), pixels, webChunk("XMP ", Buffer.from("private"))]);
  image.writeUInt32LE(image.length - 8, 4);
  const stripped = stripImageMetadata("image/webp", image);
  assert.equal(stripped.readUInt32LE(4), stripped.length - 8);
  assert.equal(stripped[20], 0x20);
  assert.ok(stripped.subarray(30).equals(pixels));
  assert.equal(stripped.includes("private"), false);
});

test("per-profile guard serializes login and runs, throttles repeats and caps global work", () => {
  let now = 1000;
  const guard = new ProfileConcurrencyGuard({ ...DEFAULT_GUARD, maxGlobalRuns: 1 }, () => now);
  const leaveLogin = guard.enter("a", "login");
  assert.throws(() => guard.enter("a", "login"), { status: 409 });
  assert.throws(() => guard.enter("a", "run"), { status: 409 });
  leaveLogin();
  const leaveRun = guard.enter("a", "run");
  assert.throws(() => guard.enter("a", "login"), { status: 409 });
  assert.throws(() => guard.enter("a", "run"), { status: 409 });
  assert.throws(() => guard.enter("b", "run"), { code: "GLOBAL_RUN_LIMIT" });
  leaveRun();
  leaveRun();
  assert.throws(() => guard.enter("a", "run"), { code: "RUN_RATE_LIMIT" });
  now += 500;
  guard.enter("a", "run")();
});

test("configuration can permit multiple runs while retaining exclusivity against login", () => {
  const guard = new ProfileConcurrencyGuard({ ...DEFAULT_GUARD, maxConcurrentRuns: 2, minRunIntervalMs: 0 });
  const a = guard.enter("p", "run");
  const b = guard.enter("p", "run");
  assert.throws(() => guard.enter("p", "login"), (error) => error instanceof GatewayError && error.status === 409);
  a();
  b();
  guard.enter("p", "login")();
});
