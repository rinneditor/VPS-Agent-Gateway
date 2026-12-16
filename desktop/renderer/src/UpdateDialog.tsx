import { useEffect, useRef, useState } from "react";
import { ArrowDownToLine, Check, CircleAlert, Monitor, X } from "lucide-react";
import type { DesktopUpdate } from "../../shared";

const initial: DesktopUpdate = {
  type: "desktopUpdate", stage: "checking", current: "", version: "", size: 0, bytes: 0, message: "",
};
const titles = {
  checking: "正在检查更新…", available: "发现新版本", downloading: "正在下载更新",
  verifying: "正在校验安装包", installing: "正在启动安装", current: "已是最新版本",
  failed: "更新未完成", cancelled: "已取消",
};
const mb = (bytes: number) => (bytes / 1048576).toFixed(1) + " MB";

export function UpdateDialog({ close }: { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [state, setState] = useState(initial);
  const [cancelling, setCancelling] = useState(false);
  function check() {
    setState(initial);
    void window.vag.call("checkDesktopUpdate").catch(() =>
      setState({ ...initial, stage: "failed", message: "无法连接更新服务，请重新检查。" }));
  }
  useEffect(() => {
    dialog.current?.showModal();
    const off = window.vag.listen(e => {
      if (e.type !== "desktopUpdate") return;
      if (e.stage === "cancelled") close();
      else { setCancelling(false); setState(e); }
    });
    check();
    return off;
  }, []);
  const { stage, bytes, size, current, version } = state;
  const percent = size ? 100 * bytes / size : 0;
  const locked = stage === "verifying" || stage === "installing";
  const downloading = stage === "downloading";
  function dismiss() {
    if (locked || cancelling) return;
    if (stage === "current" || stage === "failed") return close();
    setCancelling(true);
    void window.vag.call("cancelDesktopUpdate").catch(close);
  }
  const Icon = stage === "failed" ? CircleAlert : stage === "current" ? Check : downloading ? ArrowDownToLine : Monitor;
  return (
    <dialog className="modal appUpdate" ref={dialog} aria-labelledby="updateTitle"
      onCancel={e => { e.preventDefault(); dismiss(); }}>
      <header>
        <div className="updateBrand"><span><Icon size={22} /></span>VAG Desktop</div>
        {!locked && <button className="icon" title="关闭" disabled={cancelling} onClick={dismiss}><X /></button>}
      </header>
      <div role="status">
        <h3 id="updateTitle">{titles[stage]}</h3>
        <small>{version ? "v" + current + " → v" + version : current ? "当前版本 v" + current : "正在连接 GitHub"}</small>
      </div>
      {downloading ? (
        <div className="updateBytes">
          <div className="updateMeter" role="progressbar" aria-label="安装包下载进度" aria-valuenow={Math.floor(percent)}>
            <div style={{ transform: "scaleX(" + percent / 100 + ")" }} />
          </div>
          <div><small>{mb(bytes)} / {mb(size)}</small><b>{Math.floor(percent)}%</b></div>
        </div>
      ) : stage === "checking" || locked ? (
        <div>
          <div className="initTrack" aria-hidden="true" />
          {locked && <small>{stage === "verifying" ? "正在核对文件大小和 SHA-256…" : "校验通过。应用即将退出，安装后自动重启。"}</small>}
        </div>
      ) : stage === "available" ? (
        <p>下载大小约 {mb(size)}。校验通过后将断开会话、自动安装并重启，请先保存工作。</p>
      ) : stage === "failed" ? <p role="alert">{state.message}</p> : null}
      {!locked && (
        <div className="right">
          <button onClick={dismiss} disabled={cancelling}>{downloading ? "取消下载" : stage === "checking" ? "取消" : stage === "available" ? "稍后" : "关闭"}</button>
          {stage === "available" && <button className="primary" onClick={() => void window.vag.call("downloadDesktopUpdate")}>下载并更新</button>}
          {stage === "failed" && <button className="primary" onClick={check}>重新检查</button>}
        </div>
      )}
    </dialog>
  );
}
