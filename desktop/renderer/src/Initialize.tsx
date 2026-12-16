import { useEffect, useState } from "react";
import { CheckCircle2, Server, Monitor, UserRound, ShieldCheck, X, RefreshCw } from "lucide-react";
import {
  proxyMode,
  type VpbUpdate,
  type DeployPhase,
  type DeployPlan,
  type Inventory,
  type NodeConfig,
} from "../../shared";

const steps = {
  inspect: "正在检查系统和服务",
  gateway: "正在安装网关和运行依赖",
  desktop: "正在安装 XFCE 和 xrdp",
  account: "正在配置独立桌面用户",
  vpb: "正在安装并验证 VPB",
  verify: "正在验证所选组件",
};
const components = [
  ["gateway", "VAG 服务端", Server],
  ["desktop", "远程桌面 · XFCE", Monitor],
  ["account", "桌面自动登录", UserRound],
  ["vpb", "VPB 加速服务", ShieldCheck],
] as const;
const status = { missing: "未安装", ready: "已就绪", blocked: "需检查" };
const empty = { gateway: false, desktop: false, account: false, vpb: false };
export function Initialize({
  node,
  auto,
  close,
  errors,
}: {
  node: NodeConfig;
  auto: boolean;
  close: () => void;
  errors: Record<string, string>;
}) {
  const [state, setState] = useState<Inventory>();
  const [plan, select] = useState<DeployPlan>(empty);
  const [phase, setPhase] = useState<DeployPhase | undefined>("inspect");
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const [update, setUpdate] = useState<VpbUpdate>();
  const [updating, setUpdating] = useState("");
  const [notice, setNotice] = useState("");
  async function versions(upgrade = false) {
    setUpdating(upgrade ? "正在升级 VPB…" : "正在检查 VPB 版本…");
    setNotice("");
    try {
      const result = await window.vag.call(upgrade ? "upgradeVpb" : "checkVpb", { id: node.id });
      if (result.error === "DECLINED") return;
      setUpdate(result.update);
      if (!result.update) setNotice(errors[result.error ?? ""] ?? "检查失败，请稍后重试。");
      else if (upgrade) setNotice("升级完成，已核对版本和双协议监听。");
    } finally {
      setUpdating("");
    }
  }
  const direct = proxyMode(node) === "direct";
  function load(s: Inventory) {
    setUpdate(undefined);
    setNotice("");
    setState(s);
    const gateway = s.gateway === "missing" && s.desktop !== "blocked";
    select({ ...empty, gateway });
  }
  async function inspect(automatic = false) {
    setPhase("inspect");
    setError("");
    setState(undefined);
    setDone(false);
    const result = await window.vag.call("inspectNode", { id: node.id });
    setPhase(undefined);
    if (!result.inventory) {
      setError(result.error ?? "DEPLOY_CHECK");
      return;
    }
    const s = result.inventory;
    if (automatic && s.gateway === "ready" && s.desktop === "ready" && s.account === "ready") {
      close();
      return;
    }
    load(s);
  }
  useEffect(() => {
    const off = window.vag.listen((e) => {
      if (e.type === "deployProgress" && e.id === node.id) setPhase(e.phase);
    });
    void inspect(auto);
    return off;
  }, []);
  async function deploy() {
    setPhase("inspect");
    setError("");
    const result = await window.vag.call("deployNode", { id: node.id, ...plan });
    setPhase(undefined);
    if (result.error === "DECLINED") return;
    if (result.inventory) {
      setState(result.inventory);
      select(empty);
      setDone(true);
    } else setError(result.error ?? "DEPLOY_FAILED");
  }
  const canUse = !!state?.supported && state.sudo;
  const allowed = {
    gateway: state?.desktop !== "blocked",
    desktop: plan.gateway || state?.gateway === "ready",
    account: (plan.gateway || state?.gateway === "ready") && (plan.desktop || state?.desktop === "ready"),
    vpb: direct,
  };
  const showAccount = plan.desktop || state?.desktop !== "missing";
  const selected = Object.values(plan).some(Boolean);
  return (
    <div className="mask">
      <section className="modal initialize" role="dialog" aria-modal="true" aria-label="节点初始化">
        <header>
          <h3>{done ? "部署完成" : "节点初始化"}</h3>
          <button className="icon" disabled={!!phase || !!updating} title="关闭" onClick={close}>
            <X />
          </button>
        </header>
        <div className="initMachine">
          <b>{node.name}</b>
          <small>
            {node.sshAlias}
            {node.sshPort ? " · " + node.sshPort : ""}
          </small>
          {state && (
            <small>
              {state.ubuntu ? "Ubuntu " + state.ubuntu : "系统不受支持"} · 内存{" "}
              {(state.memory / 1024).toFixed(1)} GB · 可用磁盘 {(state.disk / 1024).toFixed(1)} GB ·{" "}
              {state.sudo ? "免密 sudo" : "无免密 sudo"}
            </small>
          )}
        </div>
        {state && (
          <>
            <div className="initList">
              {components.map(([key, label, Icon]) => {
                if (key === "account" && !showAccount) return null;
                const enabled =
                  canUse && state[key] === "missing" && allowed[key] && !done && !phase && !error;
                return (
                  <label key={key} className={key === "account" ? "subOption" : ""}>
                    <Icon />
                    <span>{label}{key !== "gateway" && state[key] === "missing" && <small className="optional">可选</small>}</span>
                    <small className={state[key]}>{status[state[key]]}</small>
                    {state[key] === "ready" ? (
                      <CheckCircle2 className="ready" />
                    ) : (
                      <input
                        aria-label={label}
                        type="checkbox"
                        disabled={!enabled}
                        checked={canUse && plan[key]}
                        onChange={(e) => {
                          const next = { ...plan, [key]: e.target.checked };
                          if (!next.gateway && state.gateway !== "ready") next.desktop = false;
                          if (!next.desktop && state.desktop !== "ready") next.account = false;
                          select(next);
                        }}
                      />
                    )}
                  </label>
                );
              })}
            </div>
            {state.vpb === "ready" && !phase && (
              <div className="vpbVersions">
                <div>
                  <b>VPB 版本</b>
                  <button className="plain" disabled={!!updating} onClick={() => versions()}>
                    检查更新
                  </button>
                  {update?.canUpgrade && (
                    <button className="primary" disabled={!!updating} onClick={() => versions(true)}>
                      升级到 {update.latest}
                    </button>
                  )}
                </div>
                <small>
                  {updating ||
                    notice ||
                    (update
                      ? "当前 " +
                        update.current +
                        " · " +
                        (update.kind === "offline"
                          ? "GitHub 暂不可用"
                          : update.kind === "none"
                            ? "暂无正式发布"
                            : "最新 " + update.latest) +
                        (update.current === "未识别" ? "，保留现有安装" : "")
                      : "通过原始 SSH 读取版本，向 GitHub 查询稳定版。升级前请断开节点。")}
                </small>
              </div>
            )}
            {!done && !phase && !error && (
              <div className="initHints">
                {!canUse ? (
                  <small>{errors.DEPLOY_PLATFORM}</small>
                ) : (
                  <>
                    {plan.gateway && (
                      <small>
                        安装 Node.js、Chrome 和系统依赖。{!state.swap && "将创建约 2 GiB Swap 并写入 fstab。"}
                      </small>
                    )}
                    {!showAccount && <small>只安装网关即可使用授权盒和管理账号，之后可随时加装桌面。</small>}
                    {plan.desktop && <small>桌面仅监听 VPS 回环地址，通过 SSH 连接。</small>}
                    {plan.account && <small>创建无 sudo 权限的独立用户 vag-desktop。</small>}
                    {plan.vpb && (
                      <small>使用公网 IPv4 和 TCP/UDP 443。部署后保留当前线路，可在节点设置中切换。</small>
                    )}
                    {!direct && state.vpb === "missing" && (
                      <small>请在节点设置中选择 VPB 加速进行安装。</small>
                    )}
                    {showAccount && state.account === "blocked" && (
                      <small>
                        自动登录需要关闭 SSH 密码和键盘交互登录，且不能有冲突账户。VAG 不修改 SSH 策略。
                      </small>
                    )}
                    {components.some(([k]) => (k !== "account" || showAccount) && state[k] === "blocked") && (
                      <small>“需检查”表示服务异常、端口占用或状态不明，自动部署会跳过该项。</small>
                    )}
                    {!selected && showAccount && <small>已有组件会保留。仅勾选需要新增的组件。</small>}
                  </>
                )}
              </div>
            )}
          </>
        )}
        {phase && (
          <div className="initProgress" role="status">
            <div className="initTrack" aria-hidden="true" />
            {steps[phase]}…
          </div>
        )}
        {error && (
          <div role="alert" className="initError">
            {errors[error] ?? "无法完成初始化。"} 请重新检测后再试。
          </div>
        )}
        {done && <small>已验证所选组件。当前连接线路保持不变。</small>}
        <div className="right">
          {!phase && !updating && !done && (
            <button className="plain" onClick={() => inspect()}>
              <RefreshCw />
              重新检测
            </button>
          )}
          <button className={!selected && state?.gateway === "ready" ? "primary" : ""} disabled={!!phase || !!updating} onClick={close}>
            {done ? "完成" : !selected && state?.gateway === "ready" && !showAccount ? "仅使用网关" : "关闭"}
          </button>
          {!done && selected && (
            <button
              className="primary"
              disabled={!!updating || !canUse || !!error || !!phase || !selected}
              onClick={deploy}
            >
              {plan.gateway && !plan.desktop && !plan.vpb ? "仅安装网关" : "部署所选组件"}
            </button>
          )}
        </div>
      </section>
    </div>
  );
}
