import { useState } from "react";
import { Activity, KeyRound, LogOut, MoreHorizontal, Trash2, UserRound } from "lucide-react";
import type { ApiSlot, ProfileSummary } from "vps-agent-gateway/protocol";
import { profileKey, type View } from "../../shared";
import { apiBinding, isApiProfile, loginLabel, supportsApi } from "../../profiles";

const labels = { authenticated: "已登录", unauthenticated: "未登录", expired: "已过期", unknown: "无法确认" };
const checkedAt = (t?: number | null) => t ? new Date(t).toLocaleTimeString("zh-CN", { hour12: false }) : "—";
type Props = {
  view: View;
  errors: Record<string, string>;
  names: Record<string, string>;
  menu: string;
  setMenu: (key: string) => void;
  account: (op: "login" | "auth", key: string) => void;
  change: (op: "logout" | "clear" | "delete", profile: ProfileSummary) => void;
  update: (slot: ApiSlot, selected?: string) => void;
  remove: (slot: ApiSlot) => void;
  tasks: () => void;
};

function ApiRow({ p, view, errors, names, update, remove }: Pick<Props, "view" | "errors" | "names" | "update" | "remove"> & {
  p: ProfileSummary;
}) {
  const slot = p.api;
  const [pending, wait] = useState(false);
  const [models, list] = useState<string[]>([]);
  const [note, report] = useState("");
  const busy = p.busy || !!p.activeRunIds.length;
  const supported = !!slot && supportsApi(view.info, slot.cli);
  const disabled = view.state !== "online" || !supported || busy || pending;
  async function probe(op: "apiTest" | "apiModels") {
    if (!slot || disabled) return;
    wait(true);
    list([]);
    report(op === "apiTest" ? "正在测试连接…" : "正在获取模型…");
    try {
      const r = await window.vag.call(op, { id: view.config.id, ...apiBinding(slot), baseUrl: slot.baseUrl, model: slot.model });
      if (!r.ok) return report(errors[r.error ?? ""] ?? "接口请求失败，请刷新后重试。");
      if (op === "apiTest") return report("连接测试通过 · " + checkedAt(Date.now()));
      list(r.models ?? []);
      report(r.models?.length ? "已获取 " + r.models.length + " 个模型" : "模型列表为空，可在更新接口时手动填写。");
    } catch { report("无法连接网关。"); }
    finally { wait(false); }
  }
  return <div className="row apiRow">
    <div className="tile"><KeyRound /></div>
    <div className="grow">
      <b>{p.id} · {names[p.cli]}</b>
      <small>{busy ? "使用中 · " : ""}{slot?.model ?? p.apiModel ?? "旧版接口"}</small>
      {slot && <small title={slot.baseUrl}>{slot.baseUrl}</small>}
      {!supported && <small>请更新网关并启用对应的 API 能力后再管理此接口。</small>}
      {note && <small role="status">{note}</small>}
      {!!models.length && <select aria-label="选择模型并打开更新接口" value="" disabled={disabled}
        onChange={e => { if (slot && e.target.value) update(slot, e.target.value); }}>
        <option value="">选择模型以更新接口</option>
        {models.map(m => <option key={m} value={m}>{m}</option>)}
      </select>}
    </div>
    <div className="slotActions">
      <button disabled={disabled} title="测试会发送简短请求，可能产生费用" onClick={() => probe("apiTest")}>测试连接</button>
      <button disabled={disabled} onClick={() => probe("apiModels")}>获取模型</button>
      <button disabled={disabled} onClick={() => slot && update(slot)}>更新接口</button>
      <button className="danger" disabled={disabled || !view.info?.capabilities?.includes("idle-delete")}
        onClick={() => slot && remove(slot)}>删除</button>
    </div>
  </div>;
}

export function ProfileGroups(props: Props) {
  const { view, names, menu, setMenu, account, change, tasks } = props;
  const accounts = view.profiles?.filter(p => !isApiProfile(p)) ?? [];
  const apis = view.profiles?.filter(isApiProfile) ?? [];
  const online = view.state === "online";
  return <>
    <section className="slotGroup" aria-label="账号槽位">
      <h3>账号槽位 <small>{accounts.length}</small></h3>
      {!accounts.length && <p>暂无账号槽位。新建后可选择登录位置。</p>}
      {accounts.map(p => {
        const key = profileKey(p), auth = view.auth[key], busy = p.busy || !!p.activeRunIds.length;
        const verifyFirst = auth?.status === "unknown";
        const login = <button className={verifyFirst ? "" : "primary"} disabled={!online || busy}
          onClick={() => account("login", key)}>{loginLabel(auth)}</button>;
        const verify = <button className={verifyFirst ? "primary" : ""} disabled={!online || busy}
          onClick={() => account("auth", key)}>核验</button>;
        return <div className="row" key={key}>
          <div className="tile"><UserRound /></div>
          <div className="grow">
            <b>{p.id} · {names[p.cli]}</b>
            <small>{busy ? "使用中 · " : ""}{p.hasBrowserCache ? "有浏览器缓存" : "无浏览器缓存"}</small>
          </div>
          <div className="grow">
            <span>{!online ? "状态待核实" : auth ? labels[auth.status] : "尚未核验"} {auth?.accountHint}</span>
            <small>{checkedAt(auth?.updatedAt)}</small>
          </div>
          {busy ? <button onClick={tasks}><Activity />查看任务</button> :
            verifyFirst ? <>{verify}{login}</> : <>{login}{verify}</>}
          <div className="relative">
            <button title="更多操作" disabled={!online || busy} className="icon"
              onClick={e => { e.stopPropagation(); setMenu(menu === key ? "" : key); }}><MoreHorizontal /></button>
            {online && !busy && menu === key && <div className="popover">
              {(p.hasBrowserCache || auth?.status === "authenticated") &&
                <button onClick={() => change("clear", p)}>清理浏览器缓存</button>}
              {auth?.status !== "unauthenticated" && <button onClick={() => change("logout", p)}><LogOut />登出</button>}
              <button className="danger" onClick={() => change("delete", p)}><Trash2 />删除槽位</button>
            </div>}
          </div>
        </div>;
      })}
    </section>
    <section className="slotGroup" aria-label="API 槽位">
      <h3>API 槽位 <small>{apis.length}</small></h3>
      {!apis.length && <p>暂无 API 槽位。可在新建槽位时选择 API 接口。</p>}
      {apis.map(p => <ApiRow {...props} p={p} key={view.config.id + ":" + profileKey(p) + ":" + p.api?.revision} />)}
    </section>
  </>;
}
