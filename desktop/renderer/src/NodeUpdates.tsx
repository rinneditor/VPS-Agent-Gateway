import { useEffect, useRef, useState } from "react";
import { Terminal, Monitor, RefreshCw, Server, ShieldCheck, X } from "lucide-react";
import type { AgentStatus, ComponentUpdate, View } from "../../shared";

const services = [
  { name: "VAG 服务端", icon: Server, check: "checkGateway", upgrade: "upgradeGateway", source: "VAG" },
  { name: "VPB 加速服务", icon: ShieldCheck, check: "checkVpb", upgrade: "upgradeVpb", source: "GitHub 正式版" },
  { name: "远程桌面", icon: Monitor, check: "checkRemoteDesktop", upgrade: "upgradeRemoteDesktop", source: "本机 APT 索引" },
] as const;
type Item = { missing?: boolean; update?: ComponentUpdate; message?: string };

export function NodeUpdates({ view, close, errors, install }: {
  install: () => void; view: View; close: () => void; errors: Record<string, string>;
}) {
  const [agentsTab, setAgentsTab] = useState(false);
  const [agents, setAgents] = useState<AgentStatus[]>([]);
  const [note, setNote] = useState("");
  const [items, setItems] = useState<Record<number, Item>>({});
  const [busy, setBusy] = useState("");
  const id = view.config.id;
  const offline = view.state === "offline" && !view.rdp;
  async function checkAgents(cli?: AgentStatus["cli"]) {
    setBusy(cli ? "正在下载并验证 CLI…" : "正在检查节点和官方版本…");
    setNote("");
    try {
      const result = await window.vag.call(cli ? "installAgent" : "checkAgents", cli ? { id, cli } : { id });
      if (result.error === "DECLINED") return;
      if (!result.agents) setNote(errors[result.error ?? ""] ?? "无法读取 CLI 版本，请重试。");
      else {
        setAgents(result.agents);
        if (cli) setNote("已验证新版本。网关最多需要 30 秒刷新 CLI 列表。");
      }
    } catch { setNote("无法连接节点，请重试。"); }
    finally { setBusy(""); }
  }
  const generation = useRef(0);
  const checking = services.some((_, i) => !items[i]);
  async function checkOne(i: number, upgrade: boolean, current: number, refresh = false) {
    const service = services[i];
    if (upgrade) setBusy("正在更新 " + service.name + "…");
    try {
      const result = await window.vag.call(upgrade ? service.upgrade : service.check,
        refresh && service.check === "checkVpb" ? { id, refresh: true } : { id });
      if (current !== generation.current || result.error === "DECLINED") return;
      const message = result.update
        ? upgrade ? "更新完成，已验证服务。" : ""
        : result.error === "VPB_MISSING" ? "未安装，可在初始化中添加。"
        : errors[result.error ?? ""] ?? "无法读取版本，请重试。";
      setItems(old => ({ ...old, [i]: { update: result.update, message, missing: result.error === "DESKTOP_MISSING" } }));
    } catch {
      if (current === generation.current)
        setItems(old => ({ ...old, [i]: { message: "连接失败，请重试。" } }));
    } finally {
      if (upgrade && current === generation.current) setBusy("");
    }
  }
  function check(refresh = false) {
    const current = ++generation.current;
    setItems({});
    services.forEach((_, i) => void checkOne(i, false, current, refresh));
  }
  useEffect(() => {
    check();
    return () => { generation.current++; };
  }, [id]);
  return (
    <div className="mask">
      <section className="modal initialize" role="dialog" aria-modal="true" aria-label="节点更新">
        <header>
          <h3>节点更新</h3>
          <button className="icon" disabled={!!busy} title="关闭" onClick={close}><X /></button>
        </header>
        <div className="initMachine"><b>{view.config.name}</b><small>{view.config.sshAlias}</small></div>
        <div className="segments agentTabs" role="group" aria-label="更新分类">
          {["节点服务", "Agent CLI"].map((label, i) => (
            <button key={label} className={agentsTab === !!i ? "active" : ""} aria-pressed={agentsTab === !!i}
              disabled={!!busy} onClick={() => {
                setAgentsTab(!!i);
                if (i && !agents.length) void checkAgents();
              }}>{label}</button>
          ))}
        </div>
        {agentsTab ? <>
          {agents.map(row => {
            const title = { codex: "Codex CLI", "claude-code": "Claude Code", antigravity: "Antigravity CLI" }[row.cli];
            const canInstall = row.managed && row.latest && (!row.current ||
              row.latest.localeCompare(row.current, "en", { numeric: true }) > 0);
            return <div key={row.cli} className="vpbVersions nodeUpdate">
              <div><Terminal size={17} /><b>{title}</b>
                {canInstall ? <button className="primary" disabled={!!busy || !offline}
                  onClick={() => checkAgents(row.cli)}>{row.current ? "更新至 " : "安装 "}{row.latest}</button>
                  : <span>{!row.managed ? "外部管理" : !row.latest ? "版本源不可用" :
                    row.latest === row.current ? "已是最新" : "当前版本较新"}</span>}
              </div>
              <small>{!row.current ? "未安装" : row.current === "unknown" ? "版本未识别" : "当前 " + row.current}
                {row.latest && " · 官方 " + row.latest}{row.wrapped && " · 保留原有入口"}</small>
            </div>;
          })}
          {busy && <div className="initTrack" aria-hidden="true" />}
          <small role="status">{busy || note || (offline ? "由节点上的 SSH 用户安装，不会自动登录。" : "请先断开节点，再安装或更新 CLI。")}</small>
        </> : <>
        {services.map(({ name, icon: Icon, source }, i) => {
          const { update, message, missing } = items[i] ?? {};
          const available = update?.kind === "stable";
          return (
            <div className="vpbVersions nodeUpdate" key={name}>
              <div>
                <Icon size={17} /><b>{name}</b>
                {missing ? (
                  <button className="plain" disabled={!!busy} onClick={install}>前往安装</button>
                ) : update?.canUpgrade ? (
                  <button className="primary" disabled={!!busy || !offline} onClick={() => checkOne(i, true, generation.current)}>
                    {update.packages ? "更新 " : "更新至 "}{update.latest}
                  </button>
                ) : available && update.current === update.latest ? <span>{update.packages ? "暂无更新" : "已是最新"}</span> : null}
              </div>
              {update?.packages ? (
                <>
                  <small>{update.current}</small>
                  <small>依据节点的 APT 索引{update.packages.length ? " · " + update.packages.map(p => p.split(" ")[0]).join("、") : ""}</small>
                </>
              ) : update && <small>当前 {update.current} · {source} {available ? update.latest :
                update.kind === "offline" ? "暂时无法访问" : "暂无发布"}</small>}
              {message && <small>{message}</small>}
              {!items[i] && <small>正在检查版本…</small>}
            </div>
          );
        })}
        <small role="status">{busy || (!offline ? "如需更新，请先断开此节点。" :
          checking ? "已完成检查的组件可以单独更新。" : "每次只更新所选组件，服务可能短暂重启。")}</small>
        </>}
        <div className="right">
          <button className="plain" disabled={!!busy || (!agentsTab && checking)} onClick={() => agentsTab ? checkAgents() : check(true)}><RefreshCw />重新检查</button>
          <button disabled={!!busy} onClick={close}>完成</button>
        </div>
      </section>
    </div>
  );
}
