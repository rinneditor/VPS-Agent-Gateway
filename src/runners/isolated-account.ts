import { chmod, lstat, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { accountBinding, checkAccount, type AccountHost } from "../server/account-roles.js";
import type { Profile } from "../security/profiles.js";
import { isMissing } from "../security/profiles.js";
import { GatewayError } from "../security/guard.js";
import { authStatus, loginViaPty } from "./common.js";
import { capture, spawnManaged, type Executor } from "./process.js";
import { BASE_ENV, BWRAP, HOME, namespace, runWithRelay, type CodexRuntime } from "./isolated-codex.js";
import type { RelayTarget } from "./api-relay.js";

function needsLogin(): never {
  throw new GatewayError(409, "CLI_AUTH_EXPIRED", "Sign in to this Codex account again.");
}

async function credential(path: string): Promise<RelayTarget> {
  const st = await lstat(path);
  if (!st.isFile() || st.nlink !== 1 || st.size > 256 * 1024 || st.uid !== process.getuid?.()) needsLogin();
  const value = JSON.parse(await readFile(path, "utf8"));
  const access = value?.tokens?.access_token, account = value?.tokens?.account_id;
  if (value?.OPENAI_API_KEY || (value?.auth_mode && value.auth_mode !== "chatgpt") ||
      typeof access !== "string" || !/^[!-~]{16,16384}$/.test(access) ||
      typeof account !== "string" || !/^[\w-]{1,128}$/.test(account)) needsLogin();
  // Only the server's fixed Responses relay sees the bearer. The executor has
  // neither auth.json nor a refresh token, even for workspace-write runs.
  return { baseUrl: "https://chatgpt.com/backend-api/codex", apiKey: access, accountId: account, model: "" };
}

export async function accountRelay(profile: Profile, revision: string) {
  const binding = { instanceId: profile.instanceId!, revision };
  await checkAccount(profile, binding);
  const target = await credential(join(profile.home, ".codex", "auth.json")).catch(needsLogin);
  await checkAccount(profile, binding);
  return target;
}

export async function isolatedAccounts(runtime: CodexRuntime, canRun: boolean, spawn: Executor = spawnManaged): Promise<AccountHost> {
  const { executable, info } = runtime;
  const loginMounts = [...namespace(executable), "--share-net", "--ro-bind", "/etc/ssl/certs", "/etc/ssl/certs",
    "--ro-bind", "/etc/resolv.conf", "/etc/resolv.conf", "--ro-bind", "/etc/hosts", "/etc/hosts"];
  // Exercise the same PTY and mounts without starting OAuth or making a request.
  const canLogin = await capture(spawn, { bin: BWRAP, cwd: "/", env: BASE_ENV,
    args: [...loginMounts, "--chdir", HOME, "/usr/bin/script", "-qefc", "/usr/bin/true", "/dev/null"] }, 5000)
    .then(result => result.code === 0, () => false);
  const status = async (file: string, signal?: AbortSignal) => {
    try {
      const target = await credential(file);
      await runtime.check();
      const result = await capture(spawn, { bin: BWRAP, cwd: "/", env: BASE_ENV, signal,
        args: [...namespace(executable), "--ro-bind", file, HOME + "/.codex/auth.json", "--chdir", HOME,
          "/opt/codex", "-c", "cli_auth_credentials_store=file", "login", "status"] });
      const text = result.stdout + "\n" + result.stderr;
      if (/\bexpired\b/i.test(text)) return authStatus("expired");
      if (result.code !== 0 || !/^\s*logged in(?:\s|$)/im.test(text) || /\bnot logged in\b/i.test(text))
        return authStatus("unknown");
      const payload = target.apiKey.split(".")[1];
      if (payload) {
        const exp = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")).exp;
        if (typeof exp === "number" && exp * 1000 <= Date.now()) return authStatus("expired");
      }
      return authStatus("authenticated");
    } catch (e) {
      signal?.throwIfAborted();
      return authStatus(isMissing(e) ? "unauthenticated" : "unknown");
    }
  };
  return {
    info, canRun, canLogin,
    authStatus: (p, signal) => status(join(p.home, ".codex", "auth.json"), signal),
    async startLogin(p, ctx) {
      if (!canLogin || ctx.mode !== "client-browser") needsLogin();
      const original = await accountBinding(p);
      const stage = await mkdtemp(join(p.tmp, "run-login-"));
      const file = join(stage, "auth.json");
      try {
        // Only the CLI's fixed login command needs provider networking and a
        // loopback listener. No project, existing account, config or host HOME.
        await runtime.check();
        const execute: Executor = command => spawn({ ...command, bin: BWRAP, cwd: "/", env: BASE_ENV,
          args: [...loginMounts, "--bind", stage, HOME + "/.codex", "--chdir", HOME, "/usr/bin/script", ...command.args] });
        let delivered: Promise<void> | undefined;
        const result = await loginViaPty({ execute, probeHome: stage }, p, {
          ...ctx, onAuthUrl: (url, cb, submit) => ctx.onAuthUrl(url, cb, input => delivered = submit(input)),
        }, "/opt/codex -c cli_auth_credentials_store=file login", (_p, signal) => status(file, signal));
        if (!delivered || result.status !== "authenticated") needsLogin();
        await delivered;
        await chmod(file, 0o600);
        await checkAccount(p, original);
        ctx.signal.throwIfAborted();
        await rename(file, join(p.home, ".codex", "auth.json"));
        return result;
      } finally { await rm(stage, { recursive: true, force: true }); }
    },
    async run(profile, req, ctx) {
      if (!canRun || !ctx.grantId || !req.accountBinding) needsLogin();
      const target = await accountRelay(profile, req.accountBinding.revision);
      return runWithRelay(runtime, profile, req, ctx, target,
        JSON.stringify([ctx.grantId, req.accountBinding.revision]));
    },
  };
}
