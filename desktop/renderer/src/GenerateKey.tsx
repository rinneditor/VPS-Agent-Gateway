import { useState, useEffect } from "react";
import { KeyRound, Copy, FolderOpen, X, Check } from "lucide-react";
import type { GeneratedKey } from "../../shared";

export type KeyRequest = { attach?: (path: string) => void };
export function GenerateKey({
  close,
  useKey,
  inline,
}: {
  close: () => void;
  useKey: (path: string, name: string) => void;
  inline: boolean;
}) {
  const [name, setName] = useState("");
  const [key, setKey] = useState<GeneratedKey>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) close();
    };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [busy, close]);
  async function generate() {
    if (busy || key) return;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(name)) {
      setError("名称以字母或数字开头，可包含短横线和下划线，最多 48 个字符。");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const result = await window.vag.call("generateKey", { name });
      if (result.generated) setKey(result.generated);
      else
        setError(
          result.error === "KEY_EXISTS"
            ? "同名私钥或公钥已存在，请换一个名称。"
            : result.error === "KEY_DIR"
              ? "无法保护密钥目录，请检查 .ssh 的路径和权限。"
              : "生成失败，请检查 Windows OpenSSH 和 .ssh 目录权限。",
        );
    } catch {
      setError("无法确认生成结果，请检查 .ssh 目录。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="mask keyMask">
      <form
        className="modal keyDialog"
        role="dialog"
        aria-modal="true"
        aria-label="生成 SSH 密钥对"
        onSubmit={(e) => {
          e.preventDefault();
          void generate();
        }}
      >
        <header>
          <h3>{key ? "SSH 密钥对已生成" : "生成 SSH 密钥对"}</h3>
          <button type="button" className="icon" disabled={busy} onClick={close} title="关闭">
            <X />
          </button>
        </header>
        {key ? (
          <>
            <div className="keyFile">
              <KeyRound />
              <div>
                <b>id_ed25519_{name}</b>
                <small>{key.path}.pub</small>
              </div>
            </div>
            <div className="keyDigest">
              <small>Ed25519 公钥指纹</small>
              <code>{key.fingerprint}</code>
            </div>
            <small>将公钥粘贴到服务商后台。没有 .pub 后缀的文件是私钥，请勿分享。</small>
            <div className="keyActions">
              <button
                type="button"
                onClick={async () => {
                  const res = await window.vag.call("copyPublicKey", { name });
                  if (res.ok) setCopied(true);
                  else setError("复制失败，请打开目录查看公钥。");
                }}
              >
                {copied ? <Check /> : <Copy />}
                {copied ? "已复制公钥" : "复制公钥"}
              </button>
              <button type="button" onClick={() => window.vag.call("showPublicKey", { name })}>
                <FolderOpen />
                打开所在目录
              </button>
            </div>
          </>
        ) : (
          <>
            <label>
              名称
              <input
                autoFocus
                name="keyName"
                required
                disabled={busy}
                maxLength={48}
                autoComplete="off"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setError("");
                }}
                placeholder="例如 VPS-4"
              />
            </label>
            <div className="keyFile">
              <KeyRound />
              <div>
                <b>Ed25519</b>
                <small>~/.ssh/id_ed25519_{name || "名称"}</small>
              </div>
            </div>
            <small>公钥和私钥保存在本机。私钥不设口令，仅当前 Windows 用户可访问。</small>
          </>
        )}
        {error && (
          <small className="keyError" role="alert">
            {error}
          </small>
        )}
        <div className="right">
          <button type="button" disabled={busy} onClick={close}>
            {key ? "完成" : "取消"}
          </button>
          {key ? (
            <button type="button" className="primary" onClick={() => useKey(key.path, name)}>
              {inline ? "使用此私钥" : "用于添加节点"}
            </button>
          ) : (
            <button className="primary" disabled={busy}>
              {busy ? "生成中…" : "生成"}
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
