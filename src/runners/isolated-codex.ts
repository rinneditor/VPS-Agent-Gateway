import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { apiBase, modelId } from "../security/codex-api.js";
import { GatewayError } from "../security/guard.js";
import { ensurePrivate, privatePath } from "../security/grants.js";
import { readCodexApi, type Profile } from "../security/profiles.js";
import { checkApiBinding, type ApiHost } from "../server/api-roles.js";
import type { RunChatRequest } from "../sdk/protocol.js";
import { relayBootstrap, withResponsesRelay } from "./api-relay.js";
import { createCodexParser } from "./codex.js";
import { stdinPrompt, streamRun, withRunFiles, type RunContext } from "./common.js";
import { capture, spawnManaged } from "./process.js";

const BWRAP = "/usr/bin/bwrap";
const HOME = "/home/agent";
const BASE_ENV = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HOME, CODEX_HOME: HOME + "/.codex",
  TERM: "dumb", NO_COLOR: "1", USER: "agent" };
const extensions = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const validThread = (id: unknown): id is string => typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id);
function unavailable(): never {
  throw new GatewayError(503, "API_ISOLATION", "The isolated Codex runtime is unavailable.");
}
function invalidSession(): never {
  throw new GatewayError(409, "CLI_SESSION_NOT_FOUND", "This session does not belong to this profile and workspace.");
}

function namespace(executable: string) {
  return ["--unshare-all", "--unshare-user", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
    "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
    "--symlink", "usr/lib64", "/lib64", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    "--dir", HOME, "--ro-bind", executable, "/opt/codex"];
}

// Each opaque handle maps to one private CLI state directory. The mapping is
// outside the mount, and the workspace identity and credential revision are part
// of its name. A caller can never supply an arbitrary CLI resume ID.
async function sessionDirectory(profile: Profile, revision: string, cwd: string, resume?: string | null) {
  const info = await stat(cwd, { bigint: true });
  const handle = resume ?? randomUUID();
  if (!/^[a-f0-9-]{36}$/.test(handle)) invalidSession();
  const hash = createHash("sha256").update(JSON.stringify([profile.instanceId, revision, cwd, String(info.dev),
    String(info.ino), String(info.birthtimeNs), handle])).digest("hex");
  const parent = join(profile.root, "api-sessions");
  ensurePrivate(parent);
  const root = join(parent, hash);
  const state = join(root, "state");
  const receipt = join(root, "thread");
  let thread: string | undefined;
  if (resume) {
    try {
      privatePath(root, "dir");
      privatePath(state, "dir");
      privatePath(receipt, "file");
      thread = await readFile(receipt, "utf8");
      if (!validThread(thread)) invalidSession();
    } catch { invalidSession(); }
  } else {
    await mkdir(root, { mode: 0o700 });
    await mkdir(state, { mode: 0o700 });
  }
  return { root, state, handle, receipt, thread };
}

async function isolatedRun(binary: string, profile: Profile, req: RunChatRequest, ctx: RunContext) {
  const api = await readCodexApi(profile);
  if (!api || !api.ownerGrant || req.workspaceMode !== "vps-workspace" || !req.vpsWorkspace || req.mcpBridge) unavailable();
  checkApiBinding(profile, api, req.apiBinding);
  const model = req.model || api.model;
  if (!modelId.test(model) || (req.effort && !/^[a-z]{1,20}$/.test(req.effort)))
    throw new GatewayError(400, "API_CONFIG", "Invalid model or effort.");
  const session = await sessionDirectory(profile, api.revision, ctx.cwd, req.sessionId);
  let thread: string | undefined;
  let committed = false;
  try {
    await withRunFiles(profile, async put => withResponsesRelay(api, ctx.signal, async (socket, ticket) => {
      const mounts = [...namespace(binary), "--ro-bind", socket, "/run/responses.sock",
        "--bind", session.state, HOME + "/.codex", req.permissionMode === "plan" ? "--ro-bind" : "--bind",
        ctx.cwd, "/workspace", "--chdir", "/workspace"];
      const args = ["exec", ...(session.thread ? ["resume", "--all"] : []), "--json", "--skip-git-repo-check",
        "-c", "cli_auth_credentials_store=file", "-c", 'approval_policy="never"',
        "-c", req.permissionMode === "plan" ? 'sandbox_mode="read-only"' : 'sandbox_mode="workspace-write"',
        "-c", 'model_provider="vag"', "-c", 'model_providers.vag.name="VAG API"',
        "-c", 'model_providers.vag.base_url="http://127.0.0.1:18080/v1"',
        "-c", 'model_providers.vag.wire_api="responses"', "-c", 'model_providers.vag.env_key="VAG_RUN_TICKET"',
        "-c", 'model_providers.vag.supports_websockets=false', "-c", 'shell_environment_policy.exclude=["VAG_RUN_TICKET"]',
        "-c", "model_providers.vag.request_max_retries=0", "-c", "model_providers.vag.stream_max_retries=0",
        "-m", model];
      if (req.effort) args.push("-c", "model_reasoning_effort=" + JSON.stringify(req.effort));
      for (const [i, image] of (req.images ?? []).entries()) {
        const name = "image-" + i + "." + extensions[image.mediaType];
        mounts.push("--ro-bind", await put(name, Buffer.from(image.dataBase64, "base64")), "/run/" + name);
        args.push("--image", "/run/" + name);
      }
      if (session.thread) args.push(session.thread);
      args.push("-");
      await streamRun(spawnManaged, { bin: BWRAP, cwd: "/", signal: ctx.signal,
        env: { ...BASE_ENV, VAG_RUN_TICKET: ticket }, input: stdinPrompt(req),
        args: [...mounts, "/usr/bin/node", "-e", relayBootstrap, "--", ...args],
      }, {
        ...ctx.sink,
        session(id) {
          if (!validThread(id) || (thread && thread !== id) || (session.thread && session.thread !== id)) invalidSession();
          thread = id;
          ctx.sink.session(session.handle);
        },
      }, createCodexParser);
    }));
    ctx.signal.throwIfAborted();
    if (!thread) invalidSession();
    if (!session.thread) await writeFile(session.receipt, thread, { flag: "wx", mode: 0o600 });
    committed = true;
  } finally {
    if (!committed && !session.thread) await rm(session.root, { recursive: true, force: true });
  }
}

/** Only explicitly configured Linux nodes can opt into paired API execution. */
export async function isolatedCodexHost(binary: string, targets: readonly string[]): Promise<ApiHost> {
  if (process.platform !== "linux" || !isAbsolute(binary) || !targets.length) unavailable();
  const executable = await realpath(binary);
  const info = await lstat(executable);
  if (!info.isFile() || (info.mode & 0o022) !== 0 || ![0, process.getuid!()].includes(info.uid)) unavailable();
  const file = await open(executable, "r");
  try {
    const magic = Buffer.alloc(4);
    await file.read(magic, 0, 4, 0);
    if (!magic.equals(Buffer.from([127, 69, 76, 70]))) unavailable();
  } finally { await file.close(); }
  const bases = new Set(targets.map(apiBase));
  const version = await capture(spawnManaged, { bin: BWRAP, cwd: "/", env: BASE_ENV,
    args: [...namespace(executable), "--chdir", HOME, "/opt/codex", "--version"] }, 5000);
  const match = version.stdout.match(/^codex(?:-cli)? (\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/);
  if (version.code !== 0 || !match) unavailable();
  return { bases, info: { cli: "codex", available: true, version: match[1]!, images: true },
    run: (profile, req, ctx) => isolatedRun(executable, profile, req, ctx) };
}
