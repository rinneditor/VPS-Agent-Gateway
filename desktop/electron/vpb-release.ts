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
export async function latest(signal: AbortSignal, request = fetch) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(14000)]);
  const get = async (url: string) => {
    const res = await request(url, {
      signal: deadline,
      redirect: "manual",
      headers: {
        "User-Agent": "VAG-Desktop",
        Accept: url === api ? "application/vnd.github+json" : "application/octet-stream",
      },
    });
    if (res.status === 403 || res.status === 429 || res.status >= 500) throw new Error("unavailable");
    return res;
  };
  try {
    signal.throwIfAborted();
    const meta = await get(api);
    if (meta.status === 404) return { kind: "none" as const, ...bundled };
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
    check(source.length === asset.size && asset.digest === "sha256:" + digest, "VPB_DIGEST");
    check(
      source.toString().includes("def install(") &&
        source.toString().includes("def download_binary(") &&
        source.toString().endsWith("\n# VAG-VPB-1 " + version + "\n"),
      "VPB_RELEASE",
    );
    return { kind: "stable" as const, source, version, digest };
  } catch (e) {
    signal.throwIfAborted();
    if (e instanceof Fault) throw e;
    return { kind: "offline" as const, ...bundled };
  }
}
