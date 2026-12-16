import { useEffect, useState } from "react";
import { Monitor, RefreshCw, Server, ShieldCheck, X } from "lucide-react";
import type { ComponentUpdate, View } from "../../shared";

const services = [
  { name: "VAG 服务端", icon: Server, check: "checkGateway", upgrade: "upgradeGateway", source: "Desktop 内置版" },
  { name: "VPB 加速服务", icon: ShieldCheck, check: "checkVpb", upgrade: "upgradeVpb", source: "GitHub 正式版" },
  { name: "远程桌面", icon: Monitor, check: "checkRemoteDesktop", upgrade: "upgradeRemoteDesktop", source: "本机 APT 索引" },
] as const;
type Item = { missing?: boolean; update?: ComponentUpdate; message?: string };

export function NodeUpdates({ view, close, errors, install }: {
  install: () => void; view: View; close: () => void; errors: Record<string, string>;
}) {
  const [items, setItems] = useState<Record<number, Item>>({});
  const [busy, setBusy] = useState("");
  const id = view.config.id;
  const offline = view.state === "offline" && !view.rdp;
  async function check(index?: number) {
    try {
      for (const [i, service] of services.entries()) {
        if (index !== undefined && i !== index) continue;
        setBusy((index === undefined ? "正在检查 " : "正在更新 ") + service.name + "…");
        try {
          const result = await window.vag.call(index === undefined ? service.check : service.upgrade, { id });
          if (result.error === "DECLINED") return;
          const message = result.update
            ? index === undefined ? "" : "更新完成，已验证服务。"
            : result.error === "VPB_MISSING" ? "未安装，可在初始化中添加。"
            : errors[result.error ?? ""] ?? "无法读取版本，请重试。";
          setItems(old => ({ ...old, [i]: { update: result.update, message, missing: result.error === "DESKTOP_MISSING" } }));
        } catch {
          setItems(old => ({ ...old, [i]: { message: "连接失败，请重试。" } }));
        }
      }
    } finally {
      setBusy("");
    }
  }
  useEffect(() => { void check(); }, [id]);
  return (
    <div className="mask">
      <section className="modal initialize" role="dialog" aria-modal="true" aria-label="节点更新">
        <header>
          <h3>节点更新</h3>
          <button className="icon" disabled={!!busy} title="关闭" onClick={close}><X /></button>
        </header>
        <div className="initMachine"><b>{view.config.name}</b><small>{view.config.sshAlias}</small></div>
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
                  <button className="primary" disabled={!!busy || !offline} onClick={() => check(i)}>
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
              {!items[i] && <small>等待读取版本…</small>}
            </div>
          );
        })}
        <small role="status">{busy || (!offline ? "检查已完成。如需更新，请先断开此节点。" :
          "每次只更新所选组件，服务可能短暂重启。")}</small>
        <div className="right">
          <button className="plain" disabled={!!busy} onClick={() => check()}><RefreshCw />重新检查</button>
          <button disabled={!!busy} onClick={close}>完成</button>
        </div>
      </section>
    </div>
  );
}
