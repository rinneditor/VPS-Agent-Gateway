import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ApiCli, ApiSlot, CodexApiDraft, NodeInfoResponse, ProfileSummary } from "vps-agent-gateway/protocol";
import { validate } from "../electron/ipc";
import { Frames, Login } from "../electron/login";
import { Monitor } from "../electron/monitor";
import type { Gateway } from "../electron/tunnel";
import { apiBinding, isApiProfile, publicAuth, publicProfile } from "../profiles";
import { ApiFields, ProfileFields } from "../renderer/src/ProfileFields";
import { ProfileGroups } from "../renderer/src/ProfileGroups";
import { profileKey, type Notice, type View } from "../shared";

const node = { id: "one", name: "Node", sshAlias: "demo-server" };
const info = {
  browser: { status: "stopped" }, timezone: "UTC",
  runners: ["codex", "claude-code"].map(cli => ({ cli, available: true, version: null, images: true })),
  capabilities: ["codex-api", "claude-api-roles-v1", "idle-delete"],
} as NodeInfoResponse;
const account: ProfileSummary = {
  id: "legacy", cli: "codex", createdAt: 10, busy: false, activeRunIds: [], hasBrowserCache: true,
};
const slot: ApiSlot = { profile: "studio", cli: "codex", instanceId: "generation", revision: "first",
  baseUrl: "https://example.test/v1", model: "demo" };
function apiRow(api = slot): ProfileSummary {
  return { ...account, id: api.profile, cli: api.cli, instanceId: api.instanceId, apiModel: api.model, api };
}
function fakeMonitor(t: TestContext, profiles: ProfileSummary[], extra: object, capabilities = info) {
  const client = { info: () => capabilities, listRuns: () => ({ runs: [] }), listProfiles: () => ({ profiles }), ...extra };
  const monitor = new Monitor(node, () => {}, () => false,
    async (_node, _dest, signal) => ({ port: 1234, signal, async close() {} }),
    (_, pipe) => ({
      node, client, signal: pipe.signal, blockedUntil: 0,
      async close() {}, async refresh() {},
      async request(fn: (client: object, signal: AbortSignal) => unknown) { return fn(client, pipe.signal); },
    } as unknown as Gateway));
  t.after(() => monitor.stop());
  return monitor;
}

test("24 · legacy accounts, API models and generation-bound API summaries remain separate and public", () => {
  assert.equal(profileKey(publicProfile(account)), "legacy:10");
  assert.equal(isApiProfile(publicProfile(account)), false);
  const old = publicProfile({ ...account, apiModel: "legacy-model" });
  assert.ok(isApiProfile(old) && !old.api && !old.hasBrowserCache);
  assert.ok(isApiProfile(publicProfile({ ...account, authType: "api" })));
  const legacy = publicProfile({ ...apiRow(), api: { ...slot, cli: undefined } } as unknown as ProfileSummary);
  assert.deepEqual(legacy.api, slot);
  const binding = { instanceId: "instance", revision: "account-revision" };
  const raw = { ...apiRow(), accountBinding: binding, home: "private-marker", token: "private-marker",
    api: { ...slot, apiKey: "private-marker" } };
  const row = publicProfile(raw);
  assert.equal(row.authType, "api");
  assert.equal(row.accountBinding, undefined);
  assert.equal(JSON.stringify(row).includes("private-marker"), false);
  assert.deepEqual(publicProfile({ ...account, accountBinding: binding }).accountBinding, binding);
  for (const patch of [{ instanceId: "other" }, { profile: "other" }, { revision: "" },
    { cli: "claude-code" as const }, { baseUrl: "https://example.test/?private-marker" }]) {
    const filtered = publicProfile({ ...apiRow(), api: { ...slot, ...patch } });
    assert.equal(filtered.api, undefined);
    assert.ok(isApiProfile(filtered));
  }
  assert.equal(publicAuth({ status: "authenticated", accountHint: "private-marker" }).accountHint, null);
  assert.equal(publicAuth({ status: "authenticated", accountHint: "a***" }).accountHint, "a***");
});

test("24 · the rendered account has one login action and the API group has only interface actions", () => {
  const names = { codex: "Codex", "claude-code": "Claude Code" };
  const noop = () => {};
  const view: View = { config: node, state: "online", auth: {}, cancelling: [], info,
    profiles: [account, publicProfile(apiRow()), publicProfile({ ...account, id: "old", apiModel: "legacy" })] };
  const render = () => renderToStaticMarkup(<ProfileGroups view={view} errors={{}} names={names} menu={profileKey(account)}
    setMenu={noop} account={noop} change={noop} update={noop} remove={noop} tasks={noop} />);
  const [accountHtml, apiHtml] = render().split('aria-label="API 槽位"');
  assert.equal(accountHtml.match(/>登录<\/button>/g)?.length, 1);
  assert.ok(accountHtml.includes("核验") && accountHtml.includes("清理浏览器缓存"));
  assert.doesNotMatch(accountHtml, /授权盒登录|本机隔离登录|获取模型|更新接口/);
  assert.doesNotMatch(apiHtml, /登录|授权|浏览器|核验|清理|登出/);
  for (const label of ["测试连接", "获取模型", "更新接口", "删除", slot.model, slot.baseUrl])
    assert.ok(apiHtml.includes(label));
  assert.match(apiHtml, /请更新网关/);
  for (const status of ["expired", "authenticated"] as const) {
    view.auth[profileKey(account)] = { status };
    assert.match(render(), />重新登录<\/button>/);
  }
  view.auth[profileKey(account)] = { status: "unknown" };
  assert.ok(render().indexOf("核验") < render().indexOf(">登录<"));
  view.profiles = [{ ...account, busy: true }];
  assert.match(render(), /查看任务/);
  assert.doesNotMatch(render(), />登录<|>删除槽位</);
  const create = renderToStaticMarkup(<ProfileFields id={node.id} info={info} names={names} errors={{}} />);
  assert.ok(create.indexOf("认证类型") < create.indexOf("Agent"));
  assert.match(create, /账号登录/);
  assert.match(create, /API 接口/);
  for (const cli of ["codex", "claude-code"] as const) {
    const fields = renderToStaticMarkup(<ApiFields id={node.id} cli={cli} errors={{}} slot={{ ...slot, cli }} />);
    assert.match(fields, /type="password"/);
    assert.match(fields, /留空保留原密钥/);
    assert.doesNotMatch(fields, /授权盒|浏览器缓存/);
  }
});

test("24 · Desktop offers one location choice and only begins the selected login mode", async t => {
  for (const mode of ["remote-browser", "client-proxy"] as const) {
    const calls: string[] = [], notices: Notice[] = [];
    const monitor = fakeMonitor(t, [account], {
      async startBrowser() { calls.push("browser"); },
      async *browserStream() { yield { type: "closed", reason: "done" }; },
      async *login(profileId: string, input: { mode: string }) {
        calls.push(input.mode);
        yield { type: "waiting", profileId };
        if (input.mode === "client-proxy")
          yield { type: "auth_url", profileId, url: "private-marker", callback: { kind: "code" } };
        else yield { type: "browser_opened", profileId };
        yield { type: "succeeded", profileId, auth: { status: "authenticated" } };
      },
      authStatus() { calls.push("verify"); return { status: "authenticated", accountHint: "private-marker" }; },
    });
    await monitor.connect();
    const login = new Login(monitor, profileKey(account), undefined, "", e => notices.push(e), () => ({
      async start() { calls.push("local"); }, async navigate() { calls.push("navigate"); },
      async code() {}, async close() { calls.push("close"); },
    }));
    await login.init();
    const first = notices[0];
    assert.ok(first.type === "login" && first.phase === "choose" && first.remote && first.remoteAvailable);
    assert.deepEqual(calls, []);
    validate(true, "begin", { mode });
    await login.start(mode);
    assert.deepEqual(calls, mode === "remote-browser" ? ["browser", mode, "verify"] :
      ["local", mode, "navigate", "verify", "close"]);
    assert.ok(notices.some(e => e.type === "login" && e.phase === "success"));
    assert.equal(JSON.stringify([notices, monitor.view]).includes("private-marker"), false);
    assert.throws(() => login.start(mode), /LOGIN_CLOSED/);
    await login.close();
  }
  assert.throws(() => validate(true, "begin", { mode: "client-browser" }));
  assert.throws(() => validate(false, "begin", { id: node.id, mode: "remote-browser" }));
  for (const op of ["login", "remote", "proxy"]) validate(false, op, { id: node.id, key: profileKey(account) });
});

test("24 · an unsupported remote browser prompts for an upgrade without starting another mode", async t => {
  const notices: Notice[] = [];
  const monitor = fakeMonitor(t, [account], {}, { ...info, browser: undefined } as unknown as NodeInfoResponse);
  await monitor.connect();
  const login = new Login(monitor, profileKey(account), undefined, "", e => notices.push(e));
  await login.init();
  assert.ok(notices.some(e => e.type === "login" && e.phase === "choose" && e.remoteAvailable === false));
  await login.start("remote-browser");
  assert.ok(notices.some(e => e.type === "login" && e.phase === "failure" && e.message.includes("请升级 VAG 服务端")));
  await login.close();
  const frames = new Frames(e => notices.push(e));
  frames.push({ type: "tabs", tabs: [{ id: "a", active: true, title: "private-marker",
    origin: "https://example.test/private-marker" }] });
  assert.equal(JSON.stringify(notices).includes("private-marker"), false);
});

test("24 · old remote-browser records keep their mode and private extensions stay outside renderer snapshots", async t => {
  const modes: string[] = [];
  const notices: Notice[] = [];
  const marker = "private-marker";
  const details = { ...info, home: marker, browser: { status: "stopped" as const, title: marker },
    desktop: { installed: false, ready: false, status: "unconfigured" as const, protocol: "rdp" as const,
      listenHost: "127.0.0.1" as const, port: 3389, detail: marker, username: marker },
    runners: info.runners.map(r => ({ ...r, detail: marker })) };
  const m = fakeMonitor(t, [account], {
    listRuns: () => ({ runs: [{ runId: "current", cli: "codex", profileId: "other", startedAt: 1,
      workspaceMode: "vps-workspace", home: marker }] }),
    async startBrowser() {},
    async *login(profileId: string, input: { mode: string }) {
      modes.push(input.mode);
      yield { type: "failed", profileId, code: "CLI_LOGIN_FAILED", message: marker };
    },
    authStatus: () => ({ status: "unknown", detail: marker }),
  }, details);
  await m.connect();
  const old = new Login(m, profileKey(account), true, "", event => notices.push(event));
  await old.init();
  assert.deepEqual(modes, ["remote-browser"]);
  assert.ok(!notices.some(e => e.type === "login" && e.phase === "choose"));
  assert.ok(notices.some(e => e.type === "login" && e.phase === "failure"));
  assert.equal(JSON.stringify([m.view, notices]).includes(marker), false);
  await old.close();
});

test("24 · both API agents bind reads, updates and idle deletion, without account or browser operations", async t => {
  for (const cli of ["codex", "claude-code"] as const) {
    const profiles: ProfileSummary[] = [], actions: string[] = [];
    const current = { ...slot, cli };
    const execute = (agent: ApiCli) => (action: string, draft: CodexApiDraft) => {
      assert.equal(agent, cli);
      actions.push(action);
      if (action === "create") {
        assert.ok(draft.apiKey && !draft.instanceId && !draft.revision);
        profiles.push(apiRow(current));
      } else {
        assert.equal(draft.apiKey, undefined);
        assert.equal(draft.instanceId, current.instanceId);
        assert.equal(draft.revision, current.revision);
        if (action === "update") profiles[0] = apiRow({ ...current, revision: "second" });
      }
      return { models: ["demo", "invalid value"] };
    };
    const monitor = fakeMonitor(t, profiles, {
      codexApi: execute("codex"), claudeApi: execute("claude-code"),
      deleteIdleProfile(id: string, instance: string, _: unknown, revision: string) {
        assert.deepEqual([id, instance, revision], [current.profile, current.instanceId, "second"]);
        actions.push("delete");
        profiles.splice(0);
      },
    });
    await monitor.connect();
    const { profile, baseUrl, model, instanceId } = current;
    const create = { id: node.id, cli, profile, baseUrl, model, apiKey: "private-marker" };
    await monitor.api("apiCreate", validate(false, "apiCreate", create));
    const key = profile + ":" + instanceId;
    assert.equal(JSON.stringify(monitor.view).includes("private-marker"), false);
    assert.throws(() => new Login(monitor, key, undefined, "", () => {}).init(), /API_CONFIGURED/);
    await assert.rejects(monitor.verify(key), /API_CONFIGURED/);
    for (const op of ["clear", "logout", "delete"]) await assert.rejects(monitor.change(op, key), /API_CONFIGURED/);
    const bound = { id: node.id, ...apiBinding(current), baseUrl, model };
    await monitor.api("apiTest", validate(false, "apiTest", bound));
    assert.deepEqual(await monitor.api("apiModels", bound), ["demo"]);
    await assert.rejects(monitor.api("apiUpdate", { ...bound, instanceId: "old" }), /PROFILE_CHANGED/);
    profiles[0] = { ...apiRow(current), activeRunIds: ["run"] };
    await assert.rejects(monitor.api("apiUpdate", bound), /PROFILE_BUSY/);
    await assert.rejects(monitor.api("apiDelete", bound), /PROFILE_BUSY/);
    profiles[0] = apiRow(current);
    await monitor.api("apiUpdate", validate(false, "apiUpdate", bound));
    for (const op of ["apiModels", "apiTest", "apiUpdate", "apiDelete"] as const)
      await assert.rejects(monitor.api(op, bound), /API_CHANGED/);
    await monitor.api("apiDelete", validate(false, "apiDelete", {
      id: node.id, ...apiBinding(current), revision: "second", confirmation: profile,
    }));
    assert.deepEqual(actions, ["create", "test", "models", "update", "delete"]);
    assert.deepEqual(monitor.view.profiles, []);
  }
});
