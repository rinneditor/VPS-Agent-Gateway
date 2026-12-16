import { useState } from "react";
import type { NodeInfoResponse } from "vps-agent-gateway/protocol";

export function ProfileFields({ id, info, errors, names }: {
  id: string; info: NodeInfoResponse; errors: Record<string, string>; names: Record<string, string>;
}) {
  const [cli, setCli] = useState(info.runners.find(r => r.available)?.cli ?? "");
  const [mode, setMode] = useState("login");
  const [url, setUrl] = useState("");
  const [key, setKey] = useState("");
  const [model, setModel] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const api = cli === "codex" && mode !== "login";
  const enabled = info.capabilities?.includes("codex-api");
  function reset() { setModels([]); setModel(""); setNote(""); setKey(""); }
  async function probe(test: boolean) {
    setBusy(true);
    setNote(test ? "正在测试 Responses 接口…" : "正在获取模型…");
    try {
      const r = await window.vag.call(test ? "apiTest" : "apiModels",
        { id, baseUrl: url.trim(), apiKey: key.trim(), model: model.trim() });
      if (!r.ok) return setNote(errors[r.error ?? ""] ?? "请求失败，请检查服务地址。");
      if (test) return setNote("连接成功，已收到完整的 Responses 响应。");
      const list = r.models ?? [];
      setModels(list);
      if (list.length === 1) setModel(list[0]);
      setNote(list.length ? "已获取 " + list.length + " 个模型，可搜索或手动输入。" : "列表为空，可手动输入模型 ID。");
    } catch { setNote("无法连接网关。"); }
    finally { setBusy(false); }
  }
  return <>
    <div className="two">
      <label>CLI<select name="cli" value={cli} disabled={busy}
        onChange={e => { setCli(e.target.value); setMode("login"); reset(); }}>
        {info.runners.map(r => <option key={r.cli} value={r.cli} disabled={!r.available}>
          {names[r.cli]}{!r.available && " · 未安装"}</option>)}
      </select></label>
      <label>槽位 ID<input required name="profile" pattern="[A-Za-z0-9][A-Za-z0-9_\-]{0,63}" placeholder="例如 personal" /></label>
    </div>
    {cli === "codex" && <label>认证方式<select value={mode} disabled={busy} onChange={e => {
      const value = e.target.value;
      reset(); setMode(value);
      setUrl(value === "openai" ? "https://api.openai.com/v1" : value === "cockpit" ? "http://127.0.0.1:49293/v1" : "");
    }}>
      <option value="login">ChatGPT 网页登录</option>
      <option value="openai" disabled={!enabled}>OpenAI API Key</option>
      <option value="cockpit" disabled={!enabled}>Cockpit Tools</option>
      <option value="custom" disabled={!enabled}>自定义 API</option>
    </select></label>}
    {cli === "codex" && !enabled && <small>请先通过「节点更新」升级 VAG 服务端以启用 API。</small>}
    {api ? <>
      <label>Base URL<input type="url" name="baseUrl" required value={url} placeholder="https://api.example.com/v1"
        readOnly={mode === "openai" || busy} onChange={e => { setUrl(e.target.value); reset(); }} /></label>
      <label>API Key<input type="password" name="apiKey" required maxLength={4096} autoComplete="new-password"
        readOnly={busy} value={key} onChange={e => { setKey(e.target.value); setModels([]); setNote(""); }} /></label>
      <label>模型 ID<div className="apiModel">
        <input required name="model" list="api-models" value={model} readOnly={busy} placeholder="选择或手动输入"
          onChange={e => { setModel(e.target.value); setNote(""); }} />
        <datalist id="api-models">{models.map(m => <option key={m} value={m} />)}</datalist>
        <button type="button" disabled={busy || !url || !key} onClick={() => probe(false)}>获取模型</button>
      </div></label>
      <div className="apiModel">
        <button type="button" disabled={busy || !model || !url || !key} onClick={() => probe(true)}>测试连接</button>
        <small role="status">{note || "测试会发送一条简短请求，可能产生费用。"}</small>
      </div>
      <small>请求由所选 VPS 发起。127.0.0.1 指该 VPS。密钥保存在远端槽位内。</small>
      {busy && <input type="hidden" name="pending" value="1" />}
    </> : <small>每个槽位拥有独立的凭据目录、会话和浏览器缓存。</small>}
  </>;
}
