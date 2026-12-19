import { createHash } from "node:crypto";
import installer from "../vendor/vpb/vps-proxy.py";
import { check, Fault } from "./store";

export const baseDigest = "b522876c93ca848a00b5aa541e41ce2da4b2dc79c4d988c2ee122e4173a0b3c7";
export const bundled = {
  version: "内置版",
  source: Buffer.from(installer.replace(/\r\n/g, "\n")),
  digest: baseDigest,
};
const repo = "rinneditor/VPS-Proxy-Bundle";
const api = "https://api.github.com/repos/" + repo + "/releases/latest";
const assetName = "vpb-vag-v1.py";
export const stable = /^v(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
export function newer(target: string, current: string) {
  if (!stable.test(target)) return false;
  if (current === bundled.version) return true;
  if (!stable.test(current)) return false;
  const a = target.slice(1).split(".").map(Number),
    b = current.slice(1).split(".").map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}
async function body(res: Response, limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  check(res.body, "VPB_RELEASE");
  const stream = res.body.getReader();
  try {
    while (true) {
      const { value, done } = await stream.read();
      if (done) break;
      size += value.length;
      check(size <= limit, "VPB_RELEASE");
      chunks.push(Buffer.from(value));
    }
  } finally {
    await stream.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
}
type Request = typeof fetch;
const electronFetch: Request = async (url, init) => {
  const { net } = await import("electron");
  if (!String(url).startsWith("https://github.com/")) return net.fetch(String(url), init);
  // net.fetch rejects manual redirects. Expose the first hop for the asset allowlist.
  const signal = init?.signal;
  signal?.throwIfAborted();
  return new Promise<Response>((resolve, reject) => {
    const req = net.request({ url: String(url), credentials: "omit", redirect: "manual",
      headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    const abort = () => { reject(signal?.reason); req.abort(); };
    signal?.addEventListener("abort", abort, { once: true });
    req.once("close", () => signal?.removeEventListener("abort", abort));
    req.on("error", reject);
    req.once("redirect", (status, _method, location) => {
      resolve(new Response(null, { status, headers: { location } }));
      req.abort();
    });
    req.once("response", res => {
      if (res.statusCode !== 200) {
        resolve(new Response(null, { status: res.statusCode }));
        req.abort();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("error", reject);
      res.on("data", chunk => {
        size += chunk.length;
        if (size > 131072) {
          reject(new Fault("VPB_RELEASE"));
          req.abort();
        } else chunks.push(chunk);
      });
      res.once("end", () => resolve(new Response(Buffer.concat(chunks))));
    });
    req.end();
  });
};

function client(signal: AbortSignal, request: Request, timeout: number) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  return async (url: string) => {
    const res = await request(url, {
      signal: deadline,
      redirect: "manual", credentials: "omit", cache: "no-store",
      headers: {
        "User-Agent": "VAG-Desktop",
        Accept: url === api ? "application/vnd.github+json" : "application/octet-stream",
      },
    });
    if (res.status === 403 || res.status === 429 || res.status >= 500) throw new Error("unavailable");
    return res;
  };
}

type Metadata = { kind: "stable"; version: string; digest: string; url: string; size: number }
  | { kind: "none" | "offline"; version: string };
export function releaseLookup(request: Request, now = Date.now) {
  let cached: { expires: number; value: Metadata } | undefined;
  return async (signal: AbortSignal, refresh = false): Promise<Metadata> => {
    signal.throwIfAborted();
    if (!refresh && cached && cached.expires > now()) return cached.value;
    const value = await metadata(signal, request);
    if (value.kind !== "offline") cached = { expires: now() + 300_000, value };
    return value;
  };
}
export const lookup = releaseLookup(electronFetch);

async function metadata(signal: AbortSignal, request: Request): Promise<Metadata> {
  try {
    const meta = await client(signal, request, 12000)(api);
    if (meta.status === 404) return { kind: "none", version: bundled.version };
    check(meta.status === 200, "VPB_RELEASE");
    const metadata = await body(meta, 512 * 1024);
    let release;
    try {
      release = JSON.parse(metadata.toString());
    } catch {
      throw new Fault("VPB_RELEASE");
    }
    const version = release?.tag_name;
    check(
      typeof version === "string" &&
        stable.test(version) &&
        release.draft === false &&
        release.prerelease === false &&
        Array.isArray(release.assets),
      "VPB_RELEASE",
    );
    const matches = release.assets.filter((a: { name: string }) => a?.name === assetName);
    check(matches.length === 1, "VPB_RELEASE");
    const asset = matches[0],
      url = "https://github.com/" + repo + "/releases/download/" + version + "/" + assetName;
    check(
      asset.browser_download_url === url &&
        asset.state === "uploaded" &&
        Number.isSafeInteger(asset.size) &&
        asset.size > 0 &&
        asset.size <= 131072 &&
        /^sha256:[a-f0-9]{64}$/.test(asset.digest),
      "VPB_RELEASE",
    );
    return { kind: "stable", version, url, size: asset.size, digest: asset.digest.slice(7) };
  } catch (e) {
    signal.throwIfAborted();
    if (e instanceof Fault) throw e;
    return { kind: "offline", version: bundled.version };
  }
}

export async function download(asset: Extract<Metadata, { kind: "stable" }>, signal: AbortSignal, request = electronFetch) {
  signal.throwIfAborted();
  const get = client(signal, request, 30000);
  const { version, url } = asset;
  let res = await get(url);
  if ([301, 302, 303, 307, 308].includes(res.status)) {
    const location = res.headers.get("location");
    check(
      location &&
        /^https:\/\/(release-assets\.githubusercontent\.com|objects\.githubusercontent\.com)\//.test(
          location,
        ),
      "VPB_RELEASE",
    );
    res = await get(location);
  }
  check(res.status === 200, "VPB_RELEASE");
  if (!res.body) throw new Fault("VPB_RELEASE");
  const source = await body(res, 131072);
  const digest = createHash("sha256").update(source).digest("hex");
  check(source.length === asset.size && asset.digest === digest, "VPB_DIGEST");
  check(
    source.toString().includes("def install(") &&
      source.toString().includes("def download_binary(") &&
      source.toString().endsWith("\n# VAG-VPB-1 " + version + "\n"),
    "VPB_RELEASE",
  );
  return { kind: "stable" as const, source, version, digest };
}

export async function latest(signal: AbortSignal, request = electronFetch) {
  try {
    signal.throwIfAborted();
    const meta = await metadata(signal, request);
    if (meta.kind !== "stable") return { kind: meta.kind, ...bundled };
    return await download(meta, signal, request);
  } catch (e) {
    signal.throwIfAborted();
    if (e instanceof Fault) throw e;
    return { kind: "offline" as const, ...bundled };
  }
}
