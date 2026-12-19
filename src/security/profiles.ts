import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, readdir, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { GatewayError } from "./guard.js";
import { CLI_IDS, pairId, type ApiCli, type ApiSlot } from "../sdk/protocol.js";
import { parseApi } from "./codex-api.js";
import { parseClaudeApi } from "./claude-api.js";
import type { CliId, CodexApi, ProfileRecord } from "../sdk/protocol.js";

const PROFILE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const RESERVED_ID = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function validateProfileId(id: string): string {
  if (!PROFILE_ID.test(id) || RESERVED_ID.test(id)) {
    throw new GatewayError(400, "INVALID_PROFILE_ID", "Use a valid, non-reserved profile ID.");
  }
  return id;
}

export function profileKey(id: string): string {
  return process.platform === "win32" ? id.toLowerCase() : id;
}

export interface Profile extends ProfileRecord {
  root: string;
  home: string;
  chrome: string;
  tmp: string;
  emptyCwd: string;
}

export function isCliId(value: unknown): value is CliId {
  return CLI_IDS.some((cli) => cli === value);
}

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function forbiddenPath(): GatewayError {
  return new GatewayError(403, "UNSAFE_PATH", "The path is outside its storage boundary or uses a symbolic link.");
}

function inside(parent: string, target: string): boolean {
  const path = relative(parent, target);
  return Boolean(path && path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path));
}

async function checkedPath(parent: string, target: string, kind: "dir" | "file"): Promise<string> {
  if (!inside(parent, target)) throw forbiddenPath();
  const stat = await lstat(target);
  if (stat.isSymbolicLink() || (kind === "dir" ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
    throw forbiddenPath();
  }
  const actual = await realpath(target);
  if (!inside(parent, actual) || profileKey(actual) !== profileKey(target)) throw forbiddenPath();
  return actual;
}

async function privateDirectory(parent: string, target: string): Promise<string> {
  try {
    await mkdir(target, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const path = await checkedPath(parent, target, "dir");
  if (process.platform !== "win32") await chmod(path, 0o700);
  return path;
}

function profilePaths(root: string) {
  return { root, home: join(root, "home"), chrome: join(root, "chrome"),
    tmp: join(root, "tmp"), emptyCwd: join(root, "empty-cwd") };
}

const homeDirs = [".config", ".local", join(".local", "share"), ".cache", ".claude", ".codex", ".gemini"];
const apiFiles: Record<ApiCli, string> = {
  codex: join(".codex", "vag-api.json"),
  "claude-code": join(".claude", "vag-api.json"),
};
const credentialFiles = [apiFiles.codex, apiFiles["claude-code"], ".claude.json", join(".claude", ".credentials.json"), join(".claude", "settings.json"),
  join(".codex", "auth.json"), join(".codex", "config.toml")];
const antigravityCredential = /^(?:antigravity[-_])?oauth[-_](?:tokens?|creds|credentials)(?:\.(?:json|bak|backup|old|tmp))*$/i;

function missingOrUnsafe(error: unknown): boolean {
  return isMissing(error) || (error instanceof GatewayError && error.code === "UNSAFE_PATH");
}

export async function ensureAntigravityState(profile: Profile): Promise<string> {
  const gemini = await checkedPath(profile.home, join(profile.home, ".gemini"), "dir");
  const state = await privateDirectory(gemini, join(gemini, "antigravity-cli"));
  for (const file of ["antigravity-oauth-token", "settings.json"]) {
    await checkedPath(state, join(state, file), "file").catch((error: unknown) => {
      if (!isMissing(error)) throw error;
    });
  }
  return state;
}

export class ProfileStore {
  private constructor(readonly home: string, readonly profilesRoot: string,
                      readonly workspacesRoot: string) {}

  static async open(dataDir = process.env.VAG_HOME ?? join(homedir(), ".vag")): Promise<ProfileStore> {
    const base = resolve(dataDir);
    if (resolve(base, "..") === base) throw forbiddenPath();
    await mkdir(base, { recursive: true, mode: 0o700 });
    if (!(await lstat(base)).isDirectory()) throw forbiddenPath();
    const home = await realpath(base);
    const profiles = await privateDirectory(home, join(home, "profiles"));
    const workspaces = await privateDirectory(home, join(home, "workspaces"));
    return new ProfileStore(home, profiles, workspaces);
  }

  async create(id: string, cli: CliId, api?: CodexApi, ownerGrant?: string): Promise<ProfileRecord> {
    const root = join(this.profilesRoot, validateProfileId(id));
    await checkedPath(this.home, this.profilesRoot, "dir");
    try {
      await mkdir(root, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (api) throw new GatewayError(409, "API_EXISTS", "Choose an unused profile ID.");
      const existing = await this.#record(id);
      if (existing.cli !== cli) {
        throw new GatewayError(409, "PROFILE_CLI_CONFLICT", "This profile already uses a different CLI.");
      }
      await this.get(id);
      return existing;
    }

    try {
      await checkedPath(this.profilesRoot, root, "dir");
      const paths = profilePaths(root);
      for (const dir of [paths.home, paths.chrome, paths.tmp, paths.emptyCwd]) {
        await privateDirectory(root, dir);
      }
      for (const dir of homeDirs) await privateDirectory(paths.home, join(paths.home, dir));
      if (api) {
        if (cli !== "codex" && cli !== "claude-code") throw new GatewayError(400, "API_CONFIG", "This CLI does not support API roles.");
        await privateDirectory(paths.home, join(paths.home, cli === "codex" ? ".codex" : ".claude"));
        const normalized = cli === "codex" ? parseApi(api) : parseClaudeApi(api);
        await writeFile(join(paths.home, apiFiles[cli]), JSON.stringify({ ...normalized, revision: randomUUID(), ownerGrant }),
          { mode: 0o600, flag: "wx" });
      }
      const record = { id, cli, createdAt: Date.now(), instanceId: randomUUID() };
      await writeFile(join(root, "meta.json"), JSON.stringify(record) + "\n", { mode: 0o600, flag: "wx" });
      return record;
    } catch (error) {
      await checkedPath(this.profilesRoot, root, "dir");
      await rm(root, { recursive: true, force: true });
      throw error;
    }
  }

  async #record(id: string): Promise<ProfileRecord> {
    const root = join(this.profilesRoot, validateProfileId(id));
    try {
      const actual = await checkedPath(this.profilesRoot, root, "dir");
      const file = await checkedPath(actual, join(actual, "meta.json"), "file");
      const value = JSON.parse(await readFile(file, "utf8")) as Partial<ProfileRecord> | null;
      if (!value || !isCliId(value.cli) || typeof value.id !== "string" ||
          typeof value.createdAt !== "number" || !Number.isFinite(value.createdAt)) {
        throw new SyntaxError("Invalid profile metadata");
      }
      if (value.id !== id) throw new GatewayError(409, "PROFILE_ID_CONFLICT", "Use the profile's original ID.");
      const instanceId = value.instanceId ?? "legacy-" + value.createdAt;
      if (typeof instanceId !== "string" || !/^[a-zA-Z0-9-]{1,64}$/.test(instanceId)) throw new SyntaxError();
      return { id, cli: value.cli, createdAt: value.createdAt, instanceId };
    } catch (error) {
      if (isMissing(error)) throw new GatewayError(404, "PROFILE_NOT_FOUND", "Profile does not exist.");
      if (error instanceof SyntaxError) {
        throw new GatewayError(409, "PROFILE_INVALID", "The profile metadata is invalid.");
      }
      throw error;
    }
  }

  async get(id: string): Promise<Profile> {
    const record = await this.#record(id);
    const paths = profilePaths(join(this.profilesRoot, id));
    try {
      for (const dir of [paths.home, paths.chrome, paths.tmp, paths.emptyCwd]) {
        await checkedPath(paths.root, dir, "dir");
      }
      for (const dir of homeDirs) await checkedPath(paths.home, join(paths.home, dir), "dir");
      for (const file of credentialFiles) {
        await checkedPath(paths.home, join(paths.home, file), "file").catch((error: unknown) => {
          if (!isMissing(error)) throw error;
        });
      }
    } catch (error) {
      if (isMissing(error)) throw new GatewayError(409, "PROFILE_INVALID", "Profile storage is incomplete.");
      throw error;
    }
    return { ...record, ...paths };
  }

  async remove(id: string): Promise<void> {
    await this.#record(id);
    const root = await checkedPath(this.profilesRoot, join(this.profilesRoot, id), "dir");
    await rm(root, { recursive: true, force: false, maxRetries: 3 });
  }

  async #records(): Promise<ProfileRecord[]> {
    await checkedPath(this.home, this.profilesRoot, "dir");
    const dirs = await readdir(this.profilesRoot, { withFileTypes: true });
    const ids = dirs.filter(entry => entry.isDirectory() && PROFILE_ID.test(entry.name) && !RESERVED_ID.test(entry.name))
      .map(entry => entry.name).sort();
    const records: ProfileRecord[] = [];
    for (const id of ids) {
      try {
        records.push(await this.#record(id));
      } catch (error) {
        if (!(error instanceof GatewayError)) throw error;
      }
    }
    return records;
  }

  async list(): Promise<string[]> {
    return (await this.#records()).map(profile => profile.id);
  }

  async listWithBrowserCache(): Promise<(ProfileRecord & {
    hasBrowserCache: boolean; apiModel?: string; api?: ApiSlot; ownerGrant?: string;
  })[]> {
    const records = await this.#records();
    return Promise.all(records.map(async record => {
      const { root, chrome } = profilePaths(join(this.profilesRoot, record.id));
      const api = record.cli === "codex" || record.cli === "claude-code"
        ? await readCliApi({ home: join(root, "home") }, record.cli) : undefined;
      if (api) return { ...record, apiModel: api.model, api: apiSummary(record, api),
        ownerGrant: api.ownerGrant, hasBrowserCache: false };
      try {
        const path = await checkedPath(root, chrome, "dir");
        return { ...record, hasBrowserCache: (await readdir(path)).length > 0 };
      } catch (error) {
        if (!missingOrUnsafe(error)) throw error;
        return { ...record, hasBrowserCache: false };
      }
    }));
  }

  async sweepStaleTemp(): Promise<void> {
    for (const { id } of await this.#records()) {
      const { root, tmp } = profilePaths(join(this.profilesRoot, id));
      try {
        const path = await checkedPath(root, tmp, "dir");
        for (const entry of await readdir(path, { withFileTypes: true })) {
          if (!entry.isDirectory() || !/^(?:run|browser)-/.test(entry.name)) continue;
          try {
            const stale = await checkedPath(path, join(path, entry.name), "dir");
            await rm(stale, { recursive: true, force: true, maxRetries: 3 });
          } catch (error) {
            if (!missingOrUnsafe(error)) throw error;
          }
        }
      } catch (error) {
        if (!missingOrUnsafe(error)) throw error;
      }
    }
  }

  async clearBrowserCache(id: string): Promise<void> {
    await this.#record(id);
    const { root, chrome } = profilePaths(join(this.profilesRoot, id));
    const path = await privateDirectory(root, chrome);
    for (const name of await readdir(path)) {
      const entry = join(path, name);
      try {
        const stat = await lstat(entry);
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
          const directory = await checkedPath(path, entry, "dir");
          await rm(directory, { recursive: true, force: true, maxRetries: 3 });
        } else {
          // Unlink browser-owned sockets and symlinks without following them.
          await unlink(entry);
        }
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
  }

  async logout(id: string, clearBrowserCache: boolean): Promise<void> {
    const { cli } = await this.#record(id);
    const { root, home } = profilePaths(join(this.profilesRoot, id));
    await checkedPath(root, home, "dir");
    let candidates = cli === "claude-code" ? [join(home, ".claude", ".credentials.json"), join(home, ".claude.json"), join(home, apiFiles[cli])]
      : cli === "codex" ? [join(home, ".codex", "auth.json"), join(home, apiFiles[cli])] : [];
    if (cli === "antigravity") {
      const dir = join(home, ".gemini", "antigravity-cli");
      try {
        const path = await checkedPath(home, dir, "dir");
        candidates = (await readdir(path)).filter(name => antigravityCredential.test(name)).map(name => join(path, name));
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    const files = await Promise.all(candidates.map(file => checkedPath(home, file, "file").catch((error: unknown) => {
      if (!isMissing(error)) throw error;
      return undefined;
    })));
    if (clearBrowserCache) await this.clearBrowserCache(id);
    for (const file of files) {
      if (file) await unlink(file).catch((error: unknown) => { if (!isMissing(error)) throw error; });
    }
  }

  async resolveVpsWorkspace(workspace: string): Promise<string> {
    const parts = workspace.split(/[\\/]/);
    if (win32.isAbsolute(workspace) || parts.some((part) =>
      !part || part === "." || part === ".." || /[:\0]/.test(part))) throw forbiddenPath();
    let path = await checkedPath(this.home, this.workspacesRoot, "dir");
    try {
      for (const part of parts) path = await checkedPath(this.workspacesRoot, join(path, part), "dir");
    } catch (error) {
      if (isMissing(error)) throw new GatewayError(404, "WORKSPACE_NOT_FOUND", "Workspace does not exist.");
      throw error;
    }
    return path;
  }

  async listWorkspaces(): Promise<string[]> {
    await checkedPath(this.home, this.workspacesRoot, "dir");
    return (await readdir(this.workspacesRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .map((entry) => entry.name).sort();
  }
}

export interface StoredApi extends CodexApi { revision: string; ownerGrant?: string }

export function apiSummary(record: ProfileRecord, api: StoredApi): ApiSlot {
  return { cli: record.cli as ApiCli, profile: record.id, instanceId: record.instanceId!, revision: api.revision, baseUrl: api.baseUrl, model: api.model };
}

export async function replaceCliApi(profile: Profile, previous: StoredApi, value: CodexApi, signal: AbortSignal) {
  const cli = profile.cli as ApiCli;
  const path = await checkedPath(profile.home, join(profile.home, apiFiles[cli]), "file");
  const temp = path + "." + randomUUID();
  const next = { ...(cli === "codex" ? parseApi(value) : parseClaudeApi(value)), revision: randomUUID(), ownerGrant: previous.ownerGrant };
  try {
    await writeFile(temp, JSON.stringify(next), { mode: 0o600, flag: "wx", flush: true });
    signal.throwIfAborted();
    await rename(temp, path);
    return apiSummary(profile, next);
  } finally {
    await unlink(temp).catch((error: unknown) => { if (!isMissing(error)) throw error; });
  }
}

export async function readCliApi(profile: Pick<Profile, "home">, cli: ApiCli): Promise<StoredApi | undefined> {
  try {
    const path = await checkedPath(profile.home, join(profile.home, apiFiles[cli]), "file");
    const raw = JSON.parse(await readFile(path, "utf8"));
    const api = cli === "codex" ? parseApi(raw) : parseClaudeApi({ baseUrl: raw.baseUrl, apiKey: raw.apiKey, model: raw.model });
    if ((raw.ownerGrant !== undefined && !pairId(raw.ownerGrant)) ||
        (raw.revision !== undefined && !pairId(raw.revision))) throw new Error();
    return { ...api, revision: raw.revision ?? "legacy-api-config", ownerGrant: raw.ownerGrant };
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw new GatewayError(409, "API_CONFIG", "Invalid API profile.");
  }
}

export async function replaceCodexApi(profile: Profile, previous: StoredApi, value: CodexApi, signal: AbortSignal) {
  return replaceCliApi(profile, previous, value, signal);
}

export async function readCodexApi(profile: Pick<Profile, "home">): Promise<StoredApi | undefined> {
  return readCliApi(profile, "codex");
}
