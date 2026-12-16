import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

const repo = "rinneditor/VPS-Agent-Gateway";
export const latestUrl = "https://api.github.com/repos/" + repo + "/releases/latest";
type Asset = { name: string; size: number; digest?: string };
type Release = { tag_name: string; draft: boolean; prerelease: boolean; assets: Asset[] };

function parse(value: string) {
  if (!/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(value)) throw Error("Invalid version");
  return value.split(".").map(Number);
}

export function desktopRelease(current: string, release: Release) {
  if (release.draft !== false || release.prerelease !== false) throw Error("Not stable");
  const version = release.tag_name.replace(/^v/, "");
  const installed = parse(current);
  const delta = parse(version).map((n, i) => n - installed[i]).find(n => n !== 0);
  if (!delta || delta < 0) return;
  const names = ["VAG-Desktop-Setup-" + version + ".exe", "VAG.Desktop.Setup." + version + ".exe"];
  const asset = release.assets.find(a => names.includes(a.name));
  if (!asset || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > 512 * 1024 ** 2 ||
      !asset.digest || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) throw Error("Unverified release");
  return {
    version, size: asset.size, hash: asset.digest.slice(7),
    url: "https://github.com/" + repo + "/releases/download/" + release.tag_name + "/" + asset.name,
  };
}

export async function stageInstaller(dir: string, response: Response,
  asset: { size: number; hash: string }, progress: (ratio: number) => void, verifying?: () => void) {
  if (response.status !== 200 || !response.body) throw Error("Download failed");
  const part = join(dir, "setup.part");
  const exe = join(dir, "setup.exe");
  const hash = createHash("sha256");
  const reader = response.body.getReader();
  const file = await open(part, "wx", 0o600);
  let bytes = 0;
  try {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.length;
        if (bytes > asset.size) throw Error("Oversized download");

        await file.writeFile(chunk.value);
        progress(bytes / asset.size);
      }

    } finally {
      await file.close();
    }
    verifying?.();
    if (bytes !== asset.size) throw Error("Incomplete download");
    for await (const chunk of createReadStream(part)) hash.update(chunk);
    if (hash.digest("hex") !== asset.hash) throw Error("Checksum mismatch");
    await rename(part, exe);
    return exe;
  } catch (error) {
    await reader.cancel().catch(() => {});
    await unlink(part).catch(() => {});
    throw error;
  }
}
