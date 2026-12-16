import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isIP } from "node:net";
import { isAbsolute, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export class CheckError extends Error {}
export const egressCheckUrl = "https://api.ipify.org/?format=json";

const host = "127.0.0.1";
const successHtml =
  '<!doctype html><html lang="zh-CN"><meta charset="utf-8">' +
  "<title>授权已提交</title><h1>授权已提交</h1><p>正在等待登录结果，可以关闭此窗口。</p>";
const pageHeaders = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
};

export async function waitFor(check, signal, message, timeout = 12000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    signal.throwIfAborted();
    const value = await check();
    if (value) return value;
    if (Date.now() >= deadline) throw new CheckError(message);
    await delay(100, undefined, { signal }).catch((error) => {
      signal.throwIfAborted();
      throw error;
    });
  }
}

function browserBinary() {
  let candidates;
  if (process.platform === "win32") {
    const bases = [
      process.env.PROGRAMFILES,
      process.env["PROGRAMFILES(X86)"],
      process.env.LOCALAPPDATA,
    ].filter(Boolean);
    candidates = ["Google/Chrome/Application/chrome.exe", "Microsoft/Edge/Application/msedge.exe"].flatMap(
      (name) => bases.map((base) => join(base, name)),
    );
  } else {
    candidates = [
      "/usr/bin/google-chrome-stable",
      "/usr/bin/google-chrome",
      "/usr/bin/microsoft-edge",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ];
  }
  const path = candidates.find(existsSync);
  if (!path) throw new CheckError("本机找不到 Chrome 或 Edge。");
  return path;
}

async function removeProfile(root, profile) {
  if ((await lstat(profile)).isSymbolicLink() || (await realpath(profile)) !== profile)
    throw new CheckError("临时目录已更改。");
  const item = relative(root, profile);
  if (!item.startsWith("vag-browser-") || isAbsolute(item) || /[\\/]/.test(item)) {
    throw new CheckError("临时浏览器目录超出应用工作区。");
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 14, retryDelay: 150 });
}

async function createProfile(directory) {
  const root = await realpath(directory);
  const profile = await mkdtemp(join(root, "vag-browser-"));
  try {
    await mkdir(join(profile, "Default"));
    await writeFile(
      join(profile, "Default", "Preferences"),
      JSON.stringify({
        credentials_enable_service: false,
        profile: { password_manager_enabled: false },
      }),
      { mode: 0o600, flag: "wx" },
    );
    return { root, profile };
  } catch (error) {
    await removeProfile(root, profile);
    throw error;
  }
}

function chromeArgs(profile, proxyUrl) {
  return [
    "--user-data-dir=" + profile,
    "--proxy-server=" + proxyUrl.replace(/^socks5h:/, "socks5:"),
    "--proxy-bypass-list=<-loopback>;localhost;127.0.0.1",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--disable-quic",
    "--lang=en-US",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-mode",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--disable-extensions",
  ];
}

function startBrowser(binary, args, root, minimized = false) {
  const child = spawn(binary, args, { cwd: root, windowsHide: minimized, stdio: "ignore" });
  const ended = new AbortController();
  const exited = new Promise((resolve) => {
    function finish() {
      ended.abort(new CheckError("隔离浏览器已退出。"));
      resolve();
    }
    child.once("error", finish);
    child.once("exit", finish);
  });
  return { child, exited, signal: ended.signal };
}

async function finishBrowser(browser) {
  if (!browser) return;
  const done = browser.exited.then(() => true);
  if (await Promise.race([done, delay(3200, false, { ref: false })])) return;
  browser.child.kill("SIGKILL");
  if (!(await Promise.race([done, delay(8000, false, { ref: false })]))) {
    throw new CheckError("隔离浏览器退出超时。");
  }
}

function closeListener(listener) {
  return new Promise((resolve) => {
    listener.close(resolve);
    listener.closeAllConnections();
  });
}

function startPage(nonce) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>账号授权</title>
    <p id="status">正在核对代理出口…</p>
    <script nonce="${nonce}">
    (async () => {
      const result = await fetch(${JSON.stringify(egressCheckUrl)}, { cache: "no-store", redirect: "error" });
      if (!result.ok) throw new Error();
      const { ip } = await result.json();
      document.getElementById("status").textContent = "正在打开账号登录页…";
      const next = await fetch(location.pathname, { method: "POST", body: ip, cache: "no-store" });
      if (!next.ok) throw new Error();
      location.replace(await next.text());
    })().catch(() => { document.getElementById("status").textContent = "代理核验或登录入口准备失败。"; });
    </script></html>`;
}

function requestWindowClose(browser) {
  if (!browser || browser.signal.aborted) return;
  if (process.platform !== "win32") {
    browser.child.kill("SIGTERM");
    return;
  }
  const closer = spawn(
    join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$p=Get-Process -Id ${browser.child.pid} -ErrorAction SilentlyContinue; if ($p) { [void]$p.CloseMainWindow() }`,
    ],
    { windowsHide: true, stdio: "ignore" },
  );
  closer.on("error", () => {});
}

export async function openNativeBrowser(directory, proxyUrl, signal, { minimized = false } = {}) {
  const binary = browserBinary();
  const { root, profile } = await createProfile(directory);
  const nonce = randomBytes(18).toString("base64url");
  const path = "/" + nonce;
  let browser, ipv4, handoff, cleaning, authority;
  const listener = createServer({ headersTimeout: 5000, requestTimeout: 5000 }, async (req, response) => {
    if (req.url !== path || req.headers.host !== authority) {
      response.writeHead(404).end();
      return;
    }
    if (req.method === "GET") {
      response
        .writeHead(200, {
          ...pageHeaders,
          "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self' https://api.ipify.org; frame-ancestors 'none'`,
        })
        .end(startPage(nonce));
      return;
    }
    if (req.method !== "POST" || req.headers.origin !== "http://" + authority || handoff) {
      response.writeHead(400).end();
      return;
    }
    try {
      let value = "";
      for await (const chunk of req) {
        value += chunk;
        if (value.length > 15) break;
      }
      if (isIP(value) !== 4 || handoff) {
        response.writeHead(400).end();
        return;
      }
      ipv4 = value;
      handoff = response;
    } catch {
      if (!response.destroyed) response.writeHead(400).end();
    }
  });
  const close = () =>
    (cleaning ??= (async () => {
      try {
        await closeListener(listener);
        requestWindowClose(browser);
        await finishBrowser(browser);
      } finally {
        await removeProfile(root, profile);
      }
    })());
  try {
    signal.throwIfAborted();
    listener.listen(0, host);
    await once(listener, "listening");
    authority = host + ":" + listener.address().port;
    // Send only the local startup address in Chrome's process arguments.
    browser = startBrowser(
      binary,
      [
        ...chromeArgs(profile, proxyUrl),
        ...(minimized ? ["--start-minimized"] : []),
        "--new-window",
        "http://" + authority + path,
      ],
      root,
      minimized,
    );
    await writeFile(join(profile, ".vag-owner"), String(browser.child.pid), { flag: "wx", mode: 0o600 });
    return {
      exited: browser.exited,
      close,
      readIpv4: (signal) =>
        waitFor(() => ipv4, AbortSignal.any([signal, browser.signal]), "公网 IPv4 探测未完成。"),
      async navigate(url, signal) {
        signal.throwIfAborted();
        if (!handoff || handoff.destroyed || handoff.writableEnded)
          throw new CheckError("浏览器的登录入口已关闭。");
        handoff.writeHead(200, { ...pageHeaders, "Content-Type": "text/plain; charset=utf-8" }).end(url);
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

function matchesResult(url, state) {
  const query = url.searchParams;
  const states = query.getAll("state");
  return (
    !url.username &&
    !url.password &&
    !url.hash &&
    states.length <= 1 &&
    (state === null || states[0] === state) &&
    (query.getAll("code").length === 1 || query.getAll("error").length === 1)
  );
}

export async function prepareLoopbackCallback({ url, callback }, submit) {
  const state = new URL(url).searchParams.get("state");
  if (callback.kind === "loopback") {
    const { port, path } = callback;
    if (
      !Number.isInteger(port) ||
      port < 1024 ||
      port > 65535 ||
      [8000, 9222].includes(port) ||
      !path.startsWith("/")
    )
      throw new CheckError("回调参数无效");
    const listener = createServer({ headersTimeout: 5000, requestTimeout: 5000 }, async (req, res) => {
      const authority = req.headers.host;
      if (
        req.method !== "GET" ||
        (authority !== "localhost:" + port && authority !== host + ":" + port) ||
        !req.url?.startsWith("/") ||
        req.url.startsWith("//") ||
        req.url.length > 8192
      ) {
        res.writeHead(404).end();
        return;
      }
      try {
        const callbackUrl = "http://" + authority + req.url;
        const parsed = new URL(callbackUrl);
        if (parsed.pathname !== path || !matchesResult(parsed, state)) {
          res.writeHead(404).end();
          return;
        }
        await submit({ callbackUrl });
        if (!res.destroyed) res.writeHead(200, pageHeaders).end(successHtml);
      } catch {
        if (!res.destroyed) res.writeHead(502, pageHeaders).end("授权提交失败，请重新启动登录。");
      }
    });
    try {
      await new Promise((resolve, reject) => {
        listener.once("error", reject);
        listener.listen({ host, port, exclusive: true }, resolve);
      });
    } catch {
      throw new CheckError("本机 OAuth 回调端口 " + port + " 无法监听。");
    }
    return () =>
      new Promise((resolve) => {
        listener.closeAllConnections();
        listener.close(resolve);
      });
  }
}

const codePattern = /^[A-Za-z0-9._~+/=-]{1,512}$/;

export function hostedCallback(text, authorization, callback) {
  const state = authorization.searchParams.get("state") ?? undefined;
  const raw = text.trim();
  if (/^https:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      const states = url.searchParams.getAll("state");
      const codes = url.searchParams.getAll("code");
      if (
        raw.length <= 8192 &&
        !/[\s\\#]/.test(raw) &&
        url.origin === callback.redirectOrigin &&
        url.pathname === callback.redirectPath &&
        !url.username &&
        !url.password &&
        states.length <= 1 &&
        (state === undefined || states[0] === state) &&
        codes.length === 1 &&
        codePattern.test(codes[0])
      ) {
        return { callbackUrl: raw };
      }
    } catch {
      /* Report a generic format error below. */
    }
  } else {
    const [code, supplied, extra] = raw.split("#");
    if (codePattern.test(code) && extra === undefined && (supplied === undefined || supplied === state)) {
      return { code, ...(state === undefined ? {} : { state }) };
    }
  }
  throw new CheckError("授权码或回调地址与本轮授权不匹配。");
}
