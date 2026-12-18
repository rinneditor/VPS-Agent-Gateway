import { useEffect, useState } from "react";
import { Copy, Eye, EyeOff, X } from "lucide-react";
import type { ConnectionInfo, NodeConfig } from "../../shared";

const fields = [["host", "SSH 主机"], ["port", "SSH 端口"], ["username", "SSH 登录名"], ["identityFile", "私钥路径"]] as const;
const messages: Record<string, string> = {
  CW_EXISTS: "CoWork 已有同名主机或相同 SSH 账号，未覆盖原配置。",
  CW_OFFLINE: "请打开支持导入的新版 CoWork，并使用同一 Windows 账号。",
  CW_SAVE: "CoWork 未保存配置，请核对主机地址、私钥路径和代理。",
  CW_ROUTE: "此线路或密钥无法自动匹配，请在 CoWork 手动配置。",
  DECLINED: "已取消导入。",
};

export function ConnectionPanel({ node, close, errors }: { node: NodeConfig; close: () => void; errors: Record<string, string> }) {
  const [info, setInfo] = useState<ConnectionInfo>();
  const [token, reveal] = useState("");
  const [busy, setBusy] = useState("");
  const [note, say] = useState("");
  const id = node.id;
  useEffect(() => {
    let active = true;
    void window.vag.call("connectionInfo", { id }).then(r => {
      if (!active) return;
      if (r.connection) setInfo(r.connection);
      else say(errors[r.error ?? ""] || "无法解析 SSH 配置。");
    }).catch(() => { if (active) say("无法读取连接信息。"); });
    const hide = () => reveal("");
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape" && !document.querySelector(".connectionPanel[aria-busy=true]")) close(); };
    window.addEventListener("blur", hide);
    window.addEventListener("keydown", escape);
    return () => { active = false; window.removeEventListener("blur", hide); window.removeEventListener("keydown", escape); };
  }, [id]);
  useEffect(() => {
    if (!token) return;
    const timer = setTimeout(() => reveal(""), 15000);
    return () => clearTimeout(timer);
  }, [token]);
  async function run(op: "copyToken" | "copyConnection" | "importCoWork" | "revealToken", field?: string) {
    reveal("");
    setBusy(op);
    say(op === "importCoWork" ? "正在读取令牌，请在 CoWork 中确认导入。" : "正在读取…");
    try {
      const r = await window.vag.call(op, field ? { id, field } : { id });
      if (!r.ok) return say(messages[r.error ?? ""] || errors[r.error ?? ""] || "操作失败，请检查 SSH 连接。");
      if (r.token && document.hasFocus()) reveal(r.token);
      say(op === "importCoWork" ? "已导入 CoWork，首次连接请核对主机指纹。" :
        op === "copyToken" ? "令牌已复制，60 秒后清除当前剪贴板中的令牌。" :
        op === "revealToken" ? "令牌将在 15 秒后或切换窗口时隐藏。" : "已复制。");
    } catch { say("操作失败，请重试。"); }
    finally { setBusy(""); }
  }
  return <div className="mask"><section className="modal initialize connectionPanel" role="dialog" aria-modal="true" aria-label="连接信息" aria-busy={!!busy}>
    <header><h3>连接信息 · {node.name}</h3><button className="icon" title="关闭" disabled={!!busy} onClick={close}><X /></button></header>
    <div className="connectionRows">
      {fields.map(([field, label]) => {
        const value = info?.[field];
        return <div key={field}><span>{label}</span><code title={String(value ?? "")}>{value ?? (!info ? "—" : info.ambiguous ? "多把密钥，请手动选择" : "默认密钥 / ssh-agent")}</code>
          <button className="icon" title={"复制" + label} disabled={!value || !!busy} onClick={() => run("copyConnection", field)}><Copy /></button></div>;
      })}
      <div><span>VAG Token</span><code>{token || "••••••••••••••••"}</code>
        <button className="icon" title={token ? "隐藏令牌" : "显示令牌"} disabled={!!busy} onClick={() => token ? reveal("") : run("revealToken")}>{token ? <EyeOff /> : <Eye />}</button>
        <button className="icon" title="复制 VAG Token" disabled={!!busy} onClick={() => run("copyToken")}><Copy /></button></div>
      <p role="status">{note || "VAG Token 用于访问此节点的网关。导入时无需复制令牌，请先打开 CoWork。"}</p>
    </div>
    <div className="right"><button disabled={!!busy} onClick={() => run("copyToken")}>复制 VAG Token</button>
      <button className="primary" disabled={!!busy || !info} onClick={() => run("importCoWork")}>导入 CoWork</button></div>
  </section></div>;
}
