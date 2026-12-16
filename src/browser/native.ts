import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import type { Stats } from "node:fs";
import { access, lstat, mkdtemp, open, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { BrowserDriver } from "./manager.js";
import { CdpSession } from "./cdp.js";
import { buildCleanChildEnv, GatewayError } from "../security/guard.js";
import type { ChildEnvOptions } from "../security/guard.js";
import { BROWSER_HEIGHT, BROWSER_WIDTH } from "../sdk/protocol.js";
import { spawnManaged } from "../runners/process.js";
import type { ManagedProcess } from "../runners/process.js";

export const CDP_PORT = 9222;
const DISPLAY = ":10";
const DISPLAY_SOCKET = "/tmp/.X11-unix/X10";
const DISPLAY_LOCK = "/tmp/.X10-lock";

export async function findExecutable(env: NodeJS.ProcessEnv, ...names: string[]): Promise<string | undefined> {
  for (const name of names) {
    const candidates = process.platform === "win32" ? [name + ".exe", name + ".cmd", name] : [name];
    for (const dir of env.PATH?.split(delimiter) ?? []) {
      for (const candidate of candidates) {
        const file = join(dir, candidate);
        try { await access(file, constants.X_OK); return file; } catch { /* Check the next directory. */ }
      }
    }
  }
  return undefined;
}

export async function loopbackPortAvailable(port: number): Promise<boolean> {
  const server = createServer();
  return new Promise((resolve) => {
    server.once("error", () => resolve(false));
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => server.close(() => resolve(true)));
  });
}

async function statIfPresent(path: string): Promise<Stats | undefined> {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
}

function displaySocketListening(path: string): Promise<boolean | undefined> {
  return new Promise((resolve) => {
    const socket = createConnection({ path });
    function finish(ready: boolean | undefined): void {
      socket.destroy();
      resolve(ready);
    }
    socket.once("connect", () => finish(true));
    socket.once("error", (error: NodeJS.ErrnoException) => {
      finish(error.code === "ENOENT" || error.code === "ECONNREFUSED" ? false : undefined);
    });
    socket.setTimeout(250, () => finish(undefined));
  });
}

function pidIsDead(pid: number): boolean {
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

function sameEntry(original: Stats | undefined, current: Stats | undefined): boolean {
  if (!original || !current) return original === current;
  return original.dev === current.dev && original.ino === current.ino && original.uid === current.uid &&
    original.mode === current.mode && original.nlink === current.nlink && original.ctimeMs === current.ctimeMs;
}

function displayBusy(): GatewayError {
  return new GatewayError(409, "BROWSER_PORT_BUSY", "The authorization display or debugging port is in use.");
}

interface DisplayChecks {
  lockPath?: string;
  socketPath?: string;
  uid?: number;
  isPidDead?(pid: number): boolean;
  socketListening?(path: string): Promise<boolean | undefined>;
  portAvailable?(): Promise<boolean>;
}

export async function ensureDisplayAvailable(signal: AbortSignal, {
  lockPath = DISPLAY_LOCK, socketPath = DISPLAY_SOCKET, uid = process.getuid?.(), isPidDead = pidIsDead,
  socketListening = displaySocketListening, portAvailable = () => loopbackPortAvailable(CDP_PORT),
}: DisplayChecks = {}): Promise<void> {
  const portsFree = async () => {
    const [port, abstract] = await Promise.all([portAvailable(), socketListening("\0" + socketPath)]);
    return port && abstract === false;
  };
  try {
    signal.throwIfAborted();
    const [lock, socket, free] = await Promise.all([statIfPresent(lockPath), statIfPresent(socketPath), portsFree()]);
    signal.throwIfAborted();
    if (!free) throw displayBusy();
    if (!lock && !socket) return;
    if (!lock || uid === undefined || lock.uid !== uid || lock.isSymbolicLink() || !lock.isFile() ||
        lock.nlink !== 1 || lock.size > 64 || (socket && (socket.uid !== uid || !socket.isSocket() || socket.isSymbolicLink()))) {
      throw displayBusy();
    }
    const file = await open(lockPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    let pid: number;
    try {
      if (!sameEntry(lock, await file.stat())) throw displayBusy();
      const match = /^\s*([1-9]\d*)\s*$/.exec(await file.readFile("utf8"));
      pid = Number(match?.[1]);
    } finally { await file.close(); }
    if (!Number.isSafeInteger(pid) || pid > 0x7fffffff || !isPidDead(pid)) throw displayBusy();
    if (socket && (await realpath(dirname(socketPath)) !== dirname(socketPath) || await socketListening(socketPath) !== false)) {
      throw displayBusy();
    }
    // Recheck the process, listeners and original entries before unlinking anything.
    const [currentLock, currentSocket, stillFree] = await Promise.all([
      statIfPresent(lockPath), statIfPresent(socketPath), portsFree(),
    ]);
    signal.throwIfAborted();
    if (!stillFree || !isPidDead(pid) || !sameEntry(lock, currentLock) || !sameEntry(socket, currentSocket)) throw displayBusy();
    if (socket) await unlink(socketPath);
    await unlink(lockPath);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof GatewayError) throw error;
    throw displayBusy();
  }
}

async function waitForDisplay(signal: AbortSignal): Promise<void> {
  for (;;) {
    signal.throwIfAborted();
    // Xvfb can use the abstract socket when WSLg owns the filesystem socket directory.
    if ((await statIfPresent(DISPLAY_SOCKET))?.isSocket() || await displaySocketListening("\0" + DISPLAY_SOCKET)) return;
    await delay(75, undefined, { signal });
  }
}

function xAuthority(): Buffer {
  // Xauthority encodes the family and each field length as network-order uint16.
  const fields = [Buffer.alloc(0), Buffer.from(DISPLAY.slice(1)), Buffer.from("MIT-MAGIC-COOKIE-1"), randomBytes(16)];
  return Buffer.concat([Buffer.from([255, 255]), ...fields.flatMap((field) => {
    const size = Buffer.alloc(2);
    size.writeUInt16BE(field.length);
    return [size, field];
  })]);
}

export function nativeBrowserDriver(opts: Omit<ChildEnvOptions, "home">): BrowserDriver {
  return {
    fetch: (url, options) => fetch(url, options),
    connect: CdpSession.connect,
    async start(profile, signal) {
      if (process.platform !== "linux") {
        throw new GatewayError(503, "BROWSER_UNAVAILABLE", "The native authorization browser requires Linux.");
      }
      const home = await mkdtemp(join(profile.tmp, "browser-"));
      const xauth = join(home, ".Xauthority");
      const env = { ...buildCleanChildEnv({ ...opts, home }), DISPLAY, XAUTHORITY: xauth };
      let screen: ManagedProcess | undefined;
      let chrome: ManagedProcess | undefined;
      let cleanup: Promise<void> | undefined;
      function stop(): Promise<void> {
        return cleanup ??= (async () => {
          try {
            try { await chrome?.stop(); }
            finally { await screen?.stop(); }
          } finally {
            await rm(home, { recursive: true, force: true });
          }
        })();
      }
      try {
        const [xvfb, binary] = await Promise.all([
          findExecutable(env, "Xvfb"), findExecutable(env, "google-chrome-stable"),
        ]);
        signal.throwIfAborted();
        if (!xvfb || !binary) {
          throw new GatewayError(503, "BROWSER_UNAVAILABLE", "Install Xvfb and Google Chrome Stable.");
        }
        await ensureDisplayAvailable(signal);
        await writeFile(xauth, xAuthority(), { mode: 0o600, flag: "wx" });
        screen = spawnManaged({ bin: xvfb, args: [DISPLAY, "-screen", "0", BROWSER_WIDTH + "x" + BROWSER_HEIGHT + "x24",
          "-nolisten", "tcp", "-noreset", "-auth", xauth], cwd: home, env });
        await Promise.race([waitForDisplay(signal), screen.done.then(() => {
          throw new Error("Xvfb exited during startup.");
        })]);
        signal.throwIfAborted();
        chrome = spawnManaged({ bin: binary, args: [
          "--user-data-dir=" + profile.chrome, "--remote-debugging-address=127.0.0.1",
          "--remote-debugging-port=" + CDP_PORT, "--window-position=0,0",
          "--window-size=" + BROWSER_WIDTH + "," + BROWSER_HEIGHT,
          "--no-first-run", "--no-default-browser-check", "--disable-features=Translate", "--disable-dev-shm-usage",
          "about:blank",
        ], cwd: home, env });
        return { closed: Promise.race([screen.done, chrome.done]), stop };
      } catch (error) {
        await stop().catch(() => undefined);
        throw error;
      }
    },
  };
}
