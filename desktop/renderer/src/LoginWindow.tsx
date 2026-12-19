import { useRef, useState, useEffect, type MouseEvent } from "react";
import { ArrowLeft, RefreshCw, ClipboardCopy, CheckCircle2, CircleAlert, Monitor, Laptop } from "lucide-react";
import type { BrowserTab } from "vps-agent-gateway/protocol";
import type { Notice, Operation } from "../../shared";

export function LoginWindow() {
  const [stage, set] = useState<Extract<Notice, { type: "login" }>>(),
    [tabs, list] = useState<BrowserTab[]>([]),
    [mode, choose] = useState<"remote-browser" | "client-proxy">("remote-browser"),
    [starting, start] = useState(false),
    [hint, note] = useState("");
  const input = useRef<HTMLInputElement>(null),
    canvas = useRef<HTMLCanvasElement>(null);
  const send = async (action: Operation, params?: Record<string, unknown>) => {
    const r = await window.vag.call(action, params);
    note(!r.ok ? "操作未完成，请检查输入或登录状态。" : action === "clipboard" ? "已复制到本机" : "");
  };
  useEffect(() => {
    let current = "",
      timer = 0;
    const off = window.vag.listen((e) => {
      if (e.type === "login") {
        set(e);
        if (e.phase === "success") timer = window.setTimeout(() => void send("close"), 1750);
      }
      if (e.type === "tabs") {
        list(e.tabs);
        const next = e.tabs.find((t) => t.active)?.id ?? "";
        if (current !== next) canvas.current?.getContext("2d")?.clearRect(0, 0, 800, 680);
        current = next;
      }
      if (e.type === "frame") {
        const img = new Image();
        const ack = () => void window.vag.call("ack", { seq: e.seq });
        img.onload = () => {
          if (current === e.tabId) canvas.current?.getContext("2d")?.drawImage(img, 0, 0, 800, 680);
          ack();
        };
        img.onerror = ack;
        img.src = "data:image/jpeg;base64," + e.dataBase64;
      }
    });
    void send("init");
    return () => {
      off();
      clearTimeout(timer);
    };
  }, []);
  const point = (e: MouseEvent<HTMLCanvasElement>) => {
    const b = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.min(799, Math.floor(((e.clientX - b.left) * 800) / b.width)),
      y: Math.min(679, Math.floor(((e.clientY - b.top) * 680) / b.height)),
    };
  };
  if (stage?.phase === "choose") return (
    <div className="login locationPicker">
      <form className="modal" aria-label="选择登录位置" onSubmit={async e => {
        e.preventDefault();
        if (starting || (mode === "remote-browser" && !stage.remoteAvailable)) return;
        start(true);
        try { await send("begin", { mode }); } finally { start(false); }
      }}>
        <header><h3>登录位置</h3><small>{stage.title}</small></header>
        <label className="loginLocation">
          <input name="location" type="radio" value="remote-browser" checked={mode === "remote-browser"}
            onChange={() => choose("remote-browser")} disabled={!stage.remoteAvailable || starting} />
          <Monitor /><span><b>VPS 浏览器登录</b><small>浏览器和 CLI 都在 VPS，本机只显示本次授权画面。</small></span>
        </label>
        {!stage.remoteAvailable && <small role="alert">此节点不支持 VPS 浏览器登录，请升级 VAG 服务端。</small>}
        <label className="loginLocation">
          <input name="location" type="radio" value="client-proxy" checked={mode === "client-proxy"}
            onChange={() => choose("client-proxy")} disabled={starting} />
          <Laptop /><span><b>本机隔离登录</b><small>使用本机独立浏览器配置，核对 VPS 网络出口。CLI 和凭据留在 VPS。</small></span>
        </label>
        <small>关闭窗口只结束本轮登录，保留原有凭据。{hint}</small>
        <div className="right">
          <button type="button" onClick={() => send("close")}>取消</button>
          <button className="primary" disabled={starting || (mode === "remote-browser" && !stage.remoteAvailable)}>开始登录</button>
        </div>
      </form>
    </div>
  );
  const manual = stage?.phase === "code",
    success = stage?.phase === "success",
    done = success || stage?.phase === "failure";
  return (
    <div className="login">
      <b>{stage?.title ?? "正在准备登录…"}</b>
      {!done && <small>{stage?.message}</small>}
      {stage?.remote && !done && (
        <>
          <div className="tools">
            <button title="后退" onClick={() => send("input", { type: "back" })}>
              <ArrowLeft />
            </button>
            <button title="刷新" onClick={() => send("input", { type: "refresh" })}>
              <RefreshCw />
            </button>
            <select
              value={tabs.find((t) => t.active)?.id ?? ""}
              onChange={(e) => send("tab", { tabId: e.target.value })}
            >
              {tabs.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.origin || "授权页面"}
                </option>
              ))}
            </select>
            <button onClick={() => send("clipboard")}>
              <ClipboardCopy />
              复制到本机
            </button>
          </div>
          <canvas
            ref={canvas}
            width={800}
            height={680}
            tabIndex={0}
            onClick={(e) => {
              e.currentTarget.focus();
              void send("input", { type: "click", ...point(e) });
            }}
            onWheel={(e) =>
              send("input", {
                type: "wheel",
                ...point(e),
                deltaX: 0,
                deltaY: Math.round(Math.max(-1000, Math.min(e.deltaY, 1000))),
              })
            }
            onPaste={(e) => {
              e.preventDefault();
              void send("input", { type: "text", text: e.clipboardData.getData("text/plain") });
            }}
            onKeyDown={(e) => {
              if (e.ctrlKey || e.metaKey) {
                if (e.key.toLowerCase() === "a") {
                  e.preventDefault();
                  void send("input", { type: "key", key: "SelectAll" });
                }
                return;
              }
              if (e.key.length === 1) {
                e.preventDefault();
                void send("input", { type: "text", text: e.key });
              } else if (
                [
                  "Tab",
                  "Enter",
                  "Backspace",
                  "Escape",
                  "ArrowLeft",
                  "ArrowRight",
                  "ArrowUp",
                  "ArrowDown",
                ].includes(e.key)
              ) {
                e.preventDefault();
                void send("input", { type: "key", key: e.key });
              }
            }}
          />
        </>
      )}
      {!done && (stage?.remote || manual) && (
        <form
          className="tools"
          onSubmit={(e) => {
            e.preventDefault();
            const field = input.current!;
            const text = field.value;
            field.value = "";
            void (manual ? send("code", { value: text }) : send("input", { type: "text", text }));
            canvas.current?.focus();
          }}
        >
          <input
            maxLength={manual ? 8192 : 512}
            autoComplete="off"
            type="password"
            ref={input}
            required
            placeholder={manual ? "粘贴授权码或回调地址" : "可直接在画面按 Ctrl+V，也可在这里输入"}
          />
          <button className="primary">{manual ? "提交回调" : "发送文本"}</button>
        </form>
      )}
      {done && (
        <div className="center">
          {success ? <CheckCircle2 color="#119969" size={62} /> : <CircleAlert size={48} color="#d47524" />}
          <h3>{stage.message}</h3>
        </div>
      )}
      <div className="right">
        <small>{hint}</small>
        <button onClick={() => send("close")}>{done ? "立即关闭" : "关闭本轮登录"}</button>
      </div>
    </div>
  );
}
