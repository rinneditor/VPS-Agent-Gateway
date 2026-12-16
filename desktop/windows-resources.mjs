import { runtimeFiles } from "./payload.mjs";
import { readFile, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { Data, NtExecutable, NtExecutableResource, Resource } from "resedit";

export default async function windowsResources({ appOutDir, packager }) {
  const { productFilename: name, version } = packager.appInfo;
  const included = await readdir(join(appOutDir, "resources/app"));
  const allowed = [...runtimeFiles, "package.json", "LICENSE"];
  if (included.some((f) => !allowed.includes(f)) || allowed.some((f) => !included.includes(f)))
    throw Error("Unexpected release files: " + included.join(","));
  const path = join(appOutDir, name + ".exe");
  const exe = NtExecutable.from(await readFile(path), { ignoreCert: true });
  const resources = NtExecutableResource.from(exe);
  const icons = Data.IconFile.from(await readFile("dist/icon.ico")).icons.map((i) => i.data);
  for (const group of Resource.IconGroupEntry.fromEntries(resources.entries))
    Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group.id, group.lang, icons);
  for (const info of Resource.VersionInfo.fromEntries(resources.entries)) {
    for (const lang of info.getAvailableLanguages()) {
      info.setFileVersion(version, lang.lang);
      info.setProductVersion(version, lang.lang);
      info.setStringValues(lang, {
        CompanyName: "VAG",
        FileDescription: name,
        InternalName: name,
        OriginalFilename: name + ".exe",
        ProductName: name,
      });
    }
    info.outputToResourceEntries(resources.entries);
  }
  resources.outputResource(exe);
  await writeFile(path, Buffer.from(exe.generate()));
}
