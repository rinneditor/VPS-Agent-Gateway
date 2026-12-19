import { useRef, useState } from "react";
import type { ApiCli, ApiSlot } from "vps-agent-gateway/protocol";
import { apiBinding, supportsApi, type DesktopInfo } from "../../profiles";

type Props = { id: string; info: DesktopInfo; errors: Record<string, string>; names: Record<string, string> };

export function ProfileFields({ id, info, errors, names }: Props) {
  const [api, setApi] = useState(false);
  const [cli, setCli] = useState<string>(info.runners.find(r => r.available)?.cli ?? "");
  const canCreate = info.runners.some(r => r.available && supportsApi(info, r.cli));
  return <>
    <label>认证类型<select value={api ? "api" : "account"} onChange={e => {
      const next = e.target.value === "api";
      setApi(next);
      if (next && !supportsApi(info, cli)) setCli(info.runners.find(r => r.available && supportsApi(info, r.cli))?.cli ?? "");
    }}>
      <option value="account">账号登录</option>
      <option value="api" disabled={!canCreate}>API 接口</option>
    </select></label>
    <div className="two">
      <label>Agent<select required name="cli" value={cli} onChange={e => setCli(e.target.value)}>
        {info.runners.filter(r => !api || r.cli !== "antigravity").map(r =>
          <option key={r.cli} value={r.cli} disabled={!r.available || (api && !supportsApi(info, r.cli))}>
            {names[r.cli]}{!r.available ? (r.unavailableReason === "not-found" ? " · 未找到入口" :
              r.unavailableReason === "probe-failed" ? " · 启动检测失败" : " · 暂不可用")
              : api && !supportsApi(info, r.cli) ? " · 网关未启用" : ""}
          </option>)}
      </select></label>
      <label>槽位 ID<input required name="profile" pattern="[A-Za-z0-9][A-Za-z0-9_\-]{0,63}" placeholder="例如 personal" /></label>
    </div>
    {api && (cli === "codex" || cli === "claude-code") ?
      <ApiFields key={cli} id={id} cli={cli} errors={errors} /> :
      <small>每个账号槽位独立保存凭据和会话，创建后可选择登录位置。</small>}
    {!canCreate && <small>创建 API 槽位需要可用的 Agent 和支持对应 API 的网关。</small>}
  </>;
}

export function ApiFields({ id, cli, errors, slot, selected }: Pick<Props, "id" | "errors"> & {
  cli: ApiCli; slot?: ApiSlot; selected?: string;
}) {
  const [url, setUrl] = useState(slot?.baseUrl ?? "");
  const [model, setModel] = useState(selected ?? slot?.model ?? "");
  const [models, setModels] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const key = useRef<HTMLInputElement>(null);
  const claude = cli === "claude-code";
  const protocol = claude ? "Messages" : "Responses";
  async function probe(test: boolean) {
    const apiKey = key.current?.value.trim();
    if (!apiKey && !slot) return setNote("请先填写密钥。");
    setBusy(true);
    setNote(test ? "正在测试 " + protocol + " 接口…" : "正在获取模型…");
    try {
      const r = await window.vag.call(test ? "apiTest" : "apiModels", {
        id, cli, ...(slot && apiBinding(slot)), baseUrl: url.trim(), model: model.trim(), ...(apiKey && { apiKey }),
      });
      if (!r.ok) return setNote(errors[r.error ?? ""] ?? "请求失败，请检查服务地址。");
      if (test) return setNote("已通过 " + protocol + " 连接测试。");
      const list = r.models ?? [];
      setModels(list);
      if (!model && list.length === 1) setModel(list[0]);
      setNote(list.length ? "已获取 " + list.length + " 个模型，可搜索或手动输入。" : "列表为空，可手动输入模型 ID。");
    } catch { setNote("无法连接网关。"); }
    finally { setBusy(false); }
  }
  return <>
    <label>Base URL（留空使用官方地址）<input type="url" name="baseUrl" maxLength={1024} value={url}
      placeholder={claude ? "https://api.anthropic.com" : "https://api.openai.com/v1"}
      readOnly={busy} onChange={e => { setUrl(e.target.value); setModels([]); setNote(""); }} /></label>
    <label>API Key{slot && "（留空保留原密钥，换址需重新填写）"}
      <input type="password" name="apiKey" ref={key} required={!slot} maxLength={claude ? 16384 : 4096}
        autoComplete="new-password" readOnly={busy} onChange={() => { setModels([]); setNote(""); }} /></label>
    <label>模型 ID<div className="apiModel">
      <input required name="model" list="api-models" value={model} readOnly={busy} maxLength={claude ? 128 : 200}
        placeholder="选择或手动输入" onChange={e => { setModel(e.target.value); setNote(""); }} />
      <datalist id="api-models">{models.map(m => <option key={m} value={m} />)}</datalist>
      <button type="button" disabled={busy} onClick={() => probe(false)}>获取模型</button>
    </div></label>
    <div className="apiModel">
      <button type="button" disabled={busy || !model.trim()} onClick={() => probe(true)}>测试连接</button>
      <small role="status">{note || "测试会发送一条简短请求，可能产生费用。"}</small>
    </div>
    <small>请求由 VPS 发起，回环地址指向该 VPS。密钥仅保存在远端槽位。</small>
    {busy && <input type="hidden" name="pending" value="1" />}
  </>;
}

export function apiInput(f: FormData) {
  const key = String(f.get("apiKey") ?? "").trim();
  return { baseUrl: String(f.get("baseUrl") ?? "").trim(), model: String(f.get("model") ?? "").trim(),
    ...(key && { apiKey: key }) };
}
