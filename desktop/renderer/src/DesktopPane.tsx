import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Maximize, Minimize, PanelsTopLeft, Monitor, Unplug } from "lucide-react";
import { lineName, type View } from "../../shared";

export function DesktopPane({ view, covered, back }: { view: View; covered: boolean; back: () => void }) {
  const id = view.config.id;
  const state = view.rdp!;
  const box = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(false);
  const display = (action: string) => window.vag.call("display", { id, action });
  useEffect(() => {
    const target = box.current!;
    if (covered || state.detached) {
      void display("hide");
      return;
    }
    let frame = 0;
    const size = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const rect = target.getBoundingClientRect();
        void window.vag.call("viewport", {
          id,
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        });
      });
    };
    const observer = new ResizeObserver(size);
    observer.observe(target);
    window.addEventListener("resize", size);
    size();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", size);
      void display("hide");
    };
  }, [id, covered, state.detached]);
  const fullscreen = (yes: boolean) => {
    setFull(yes);
    void display(yes ? "full" : "restore");
  };
  useEffect(() => {
    if (covered || state.detached) setFull(false);
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && full) fullscreen(false);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [full, covered, state.detached]);
  return (
    <main className={"desktopPane" + (full ? " expanded" : "")}>
      <div className="desktopBar">
        <button className="plain" onClick={back}>
          <ArrowLeft />
          管理
        </button>
        <strong>{view.config.name}</strong>
        <small>
          {state.detached
            ? "独立窗口"
            : state.stage === "session"
              ? "XFCE 会话运行中"
              : state.stage === "connected"
                ? "RDP 已连接"
                : "正在连接…"}
          {" · "}
          {lineName(view.config, "desktop")}
          {view.desktopCheck?.status === "ok" && Date.now() - view.desktopCheck.at < 60000 && (
            <span title="最近一次桌面 SSH 往返中位数"> · {view.desktopCheck.ms} ms</span>
          )}
        </small>
        {!state.detached && (
          <>
            <select aria-label="画面尺寸" value={state.mode} onChange={(e) => display(e.target.value)}>
              <option value="dynamic">动态分辨率</option>
              <option value="fit">适应窗口</option>
              <option value="actual">原始尺寸</option>
            </select>
            <button className="icon" title={full ? "退出全屏" : "全屏"} onClick={() => fullscreen(!full)}>
              {full ? <Minimize /> : <Maximize />}
            </button>
          </>
        )}
        <button
          className="icon"
          title={state.detached ? "返回内嵌" : "独立窗口"}
          onClick={() => display(state.detached ? "dock" : "detach")}
        >
          <PanelsTopLeft />
        </button>
        <button className="danger" onClick={() => window.vag.call("endRdp", { id })}>
          <Unplug />
          断开
        </button>
      </div>
      <div ref={box} className="rdpCanvas">
        <Monitor size={38} />
        {state.detached ? (
          <button onClick={() => display("dock")}>返回内嵌桌面</button>
        ) : (
          <span>
            {state.stage === "starting" ? "正在连接，请留意 Windows 证书提示…" : "正在载入远程画面…"}
          </span>
        )}
      </div>
    </main>
  );
}
