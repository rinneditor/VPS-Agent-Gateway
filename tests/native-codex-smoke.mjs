import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

import { build } from "esbuild";
import { execFileSync } from "node:child_process";
const bundle = await build({ entryPoints: ["src/runners/native-codex.ts"], write: false,
  bundle: true, platform: "node", format: "esm" });
const { codexTurn } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const root = await mkdtemp(join(tmpdir(), "vag-native-"));
const children = [];
const timeout = AbortSignal.timeout(45000);
function launch(args, name) {
  const cwd = join(root, name);
  const child = spawn("codex", args, { cwd, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    HOME: cwd, USERPROFILE: cwd, CODEX_HOME: cwd, TEMP: cwd, TMP: cwd, LOCALAPPDATA: cwd, APPDATA: cwd },
    windowsHide: true, stdio: ["overlapped", "overlapped", "overlapped"] });
  children.push(child);
  child.stdin.on("error", () => {});
  return child;
}
try {
  await Promise.all(["role", "project"].map(name => mkdir(join(root, name))));
  const token = randomBytes(32).toString("base64url");
  const executor = launch(["exec-server", "--listen", "ws://127.0.0.1:0", "--ws-auth", "capability-token",
    "--ws-token-sha256", createHash("sha256").update(token).digest("hex")], "project");
  const url = await new Promise((resolve, reject) => {
    const fail = () => reject(new Error("No executor endpoint"));
    timeout.addEventListener("abort", fail, { once: true });
    executor.once("exit", fail);
    for (const source of [executor.stdout, executor.stderr]) {
      const lines = createInterface({ input: source });
      lines.on("line", line => {
        const address = line.match(/ws:\/\/127\.0\.0\.1:[1-9]\d{0,4}/)?.[0];
        if (address) resolve(address);
      });
    }
  });
  console.log("exec-server endpoint ready");
  const role = launch(["app-server", "--listen", "stdio://"], "role");
  role.stderr.resume();
  const lines = createInterface({ input: role.stdout });
  let id = 0;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    if (method === "turn/start") throw Error("Blocked model request");
    timeout.throwIfAborted();
    const key = ++id;
    const fail = () => reject(new Error("No reply for " + method));
    timeout.addEventListener("abort", fail, { once: true });
    const receive = line => {
      const msg = JSON.parse(line);
      if (msg.id !== key) return;
      lines.off("line", receive);
      timeout.removeEventListener("abort", fail);
      if (msg.error) reject(new Error("Unavailable: " + method + " (" + msg.error.code + ")"));
      else resolve(msg.result);
    };
    lines.on("line", receive);
    role.stdin.write(JSON.stringify({ id: key, method, params }) + "\n");
  });
  await rpc("initialize", { clientInfo: { name: "vag_local_fixture", version: "1" }, capabilities: { experimentalApi: true } });
  role.stdin.write('{"method":"initialized"}\n');
  const environmentId = randomUUID();
  await rpc("environment/add", { environmentId, execServerUrl: url, authBearerToken: token });
  const { cwd } = await rpc("environment/info", { environmentId });
  assert.equal(cwd?.toLowerCase(), pathToFileURL(join(root, "project")).href.toLowerCase());
  const project = join(root, "project");
  const version = execFileSync("codex", ["--version"], { encoding: "utf8" }).trim();
  for (const mode of ["plan", "default", "auto"]) {
    const blocked = new Error("intercepted");
    const report = { platform: process.platform, version, mode, environment: "verified", result: "not-run" };
    const session = { async call(method, params) {
      if (method === "turn/start") {
        assert.equal(params.environments.length, 1);
        assert.equal(params.environments[0].environmentId, environmentId);
        throw blocked;
      }
      const data = await rpc(method, params);
      if (method === "thread/start") {
        Object.assign(report, { rootMatches: data.cwd === project && data.runtimeWorkspaceRoots?.length === 1 &&
          data.runtimeWorkspaceRoots[0] === project, sandbox: data.sandbox?.type,
          writes: data.sandbox?.writableRoots?.map(r => r === project ? "project" : "other") ?? [],
          network: data.sandbox?.networkAccess, approval: data.approvalPolicy });
      }
      return data;
    } };
    try {
      await codexTurn(session, { message: "never submitted" }, { signal: timeout },
        { environmentId, cwd: project, runtimeWorkspaceRoots: [project] }, mode);
      throw new Error("Missing turn boundary");
    } catch (error) {
      if (error === blocked) report.result = "verified";
      else if (error.code === "CAPABILITY_UNAVAILABLE") report.result = "unavailable";
      else { report.result = "failed"; process.exitCode = 1; }
    }
    console.log(JSON.stringify(report));
  }
} finally {
  await Promise.all(children.map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const closed = once(child, "close");
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 1200);
    await closed;
    clearTimeout(timer);
  }));
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
