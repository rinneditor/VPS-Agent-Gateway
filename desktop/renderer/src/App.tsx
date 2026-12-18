import { useState, useEffect, useRef, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  Monitor,
  Plus,
  Server,
  Power,
  RefreshCw,
  Settings2,
  ArrowUpRight,
  MonitorUp,
  Download,
  Layers3,
  CirclePlus,
  ChevronRight,
  UserRoundPlus,
  Copy,
  ShieldCheck,
  Cable,
  X,
  TriangleAlert,
  UserRound,
  Activity,
  Trash2,
  LogOut,
  Gauge,
  MoreHorizontal,
  Clock3,
  PanelTop,
  FolderOpen,
  KeyRound,
} from "lucide-react";
import {
  profileKey,
  proxyMode,
  isVpb,
  lineName,
  type VpbPhase,
  type ProxyMode,
  type View,
  type NodeConfig,
  type Operation,
} from "../../shared";
import type { ProfileSummary } from "vps-agent-gateway/protocol";
import { GenerateKey, type KeyRequest } from "./GenerateKey";
import { ProfileFields } from "./ProfileFields";
import { UpdateDialog } from "./UpdateDialog";
import { ConnectionPanel } from "./ConnectionPanel";
import { NodeUpdates } from "./NodeUpdates";
import { Initialize } from "./Initialize";
import { WindowBar } from "./WindowBar";
import { DesktopPane } from "./DesktopPane";
import { LoginWindow } from "./LoginWindow";
import "./style.css";

const labels = { offline: "未连接", connecting: "连接中", online: "在线", retry: "重连中", paused: "已暂停" };
const desktop = {
  ready: "桌面服务就绪",
  degraded: "桌面配置异常",
  unconfigured: "尚未配置桌面",
  stopped: "桌面服务已停止",
};
const authLabels = {
  authenticated: "已登录",
  unauthenticated: "未登录",
  expired: "已过期",
  unknown: "无法确认",
};
const names = { "claude-code": "Claude Code", codex: "Codex", antigravity: "Antigravity" };
const errors: Record<string, string> = {
  DEPLOY_PLATFORM: "需要 Ubuntu 22.04、24.04 或 26.04 x64、systemd 和支持免密 sudo 的普通用户。",
  DEPLOY_CHECK: "无法检查 VPS，请确认 SSH、Python 3、ss 和 systemd 可用。",
  DEPLOY_CONFLICT: "服务状态已变更或存在残留配置，已停止部署。",
  API_CONFIG: "请检查 Base URL、密钥和模型 ID。非回环地址需要 HTTPS。",
  API_EXISTS: "该槽位已存在，请使用新的槽位 ID。",
  API_UPGRADE: "请先更新 VAG 服务端。",
  API_DENIED: "密钥无效或没有访问权限。",
  API_LIMIT: "服务商限流或额度不足。",
  API_MODELS: "无法获取模型列表，请检查地址或手动填写模型。",
  API_RESPONSES: "未收到完整的 Responses 流，请检查模型、地址与服务兼容性。",
  API_CONFIGURED: "该槽位已配置 API，无需网页登录。",
  CLI_INSTALL: "安装未完成，请检查节点网络、磁盘和用户目录权限。",
  CLI_NPM: "节点缺少 npm，请先安装 Node.js 和 npm。",
  CLI_EXTERNAL: "此安装需要由原管理工具维护，请使用普通 SSH 用户。",
  CLI_CHANGED: "版本或安装路径已变化，请重新检查。",
  GATEWAY_MISSING: "网关未安装或未运行，请先检查节点初始化状态。",
  GATEWAY_BUSY: "有任务或授权会话正在运行，请结束后再更新。",
  GATEWAY_RESTORED: "新版验证失败，已恢复并验证旧版。",
  GATEWAY_RECOVERY: "服务未能恢复，请检查 vag.service 和备份 ~/.vag/bin/vag.mjs.previous。",
  DEPLOY_BUSY: "正在初始化节点，请稍后再试。",
  DEPLOY_DISK: "磁盘空间不足，请为网关、桌面和 Swap 留出空间。",
  DEPLOY_SWAP: "检测到未启用的 /swapfile，已保留原文件。",
  DEPLOY_GATEWAY: "网关未通过安装或健康检查，请检查软件源、磁盘与 vag 用户服务。",
  DESKTOP_PLAN: "更新还涉及其他依赖，请在节点上检查 APT 更新计划。",
  DESKTOP_APT: "桌面软件包更新未完成，请检查 APT 软件源和安装状态。",
  DESKTOP_SUDO: "更新桌面需要免密 sudo 权限。",
  DESKTOP_MISSING: "未安装远程桌面。",
  DEPLOY_DESKTOP: "桌面未就绪，请检查 XFCE 和 xrdp 服务。",
  DEPLOY_TIMEOUT: "等待超时，远端安装可能仍在运行。",
  DEPLOY_FAILED: "部署未完成，已安装的组件会保留。",
  VPB_CONFIG: "VPB 参数无效或已过期。请断开节点，在设置中重新导入。",
  VPB_STORAGE: "当前系统无法使用 Windows 用户加密，未保存 VPB 凭据。",
  VPB_IMPORT: "无法读取 VPB。请检查 SSH 连接、免密 sudo 和远端 VPB 部署。",
  VPB_MISSING: "此 VPS 未安装 VPB。勾选自动安装后重新保存。",
  VPB_STOPPED: "已发现 VPB，但服务未运行。请检查 vps-proxy.service，未重新安装。",
  VPB_PARTIAL: "发现残留文件或异常的 VPB 服务。为保护原配置，已停止安装。",
  VPB_SUDO: "当前 SSH 用户无法使用免密 sudo，请检查 VPS 权限。",
  VPB_PLATFORM: "需要 systemd Linux、Python 3.8+、ss、curl 和 openssl，支持 x86_64 或 ARM64。",
  VPB_ADDRESS: "无法确定公网 IPv4。请在「安装选项」填写这台 VPS 的公网 IPv4。",
  VPB_PORT: "VPB 端口无效或已占用。请在「安装选项」选择空闲的 TCP 和 UDP 端口。",
  VPB_RELEASE: "VPB 正式版缺少有效的兼容安装包，已停止操作。",
  VPB_CHANGED: "VPB 版本或服务状态已改变，请重新检查更新。",
  VPB_ROLLED_BACK: "新版启动失败，已恢复原版 VPB 并验证监听。",
  VPB_ROLLBACK_FAILED: "自动恢复失败，请通过 SSH 检查 vps-proxy.service。",
  VPB_DIGEST: "VPB 安装脚本或 sing-box 下载包未通过校验，已停止安装。",
  VPB_DOWNLOAD: "VPS 下载 sing-box 失败，请检查 VPS 到 GitHub 的连接后重试。",
  VPB_INSTALL: "VPB 安装未完成，请检查 VPS 的 systemd 服务和安装目录后重试。",
  VPB_BUSY: "正在配置 VPB，请稍后重试。",
  VPB_TIMEOUT: "等待 VPS 超时，未保存本机设置。请稍后重新保存以检查远端状态。",
  VPB_UNREACHABLE:
    "已读取 VPB，但线路验证失败。请检查云防火墙的 TCP、UDP 入站规则和 SSH 回环访问，再重新保存。",
  VPB_CORE: "内置代理核心未能启动或未通过校验，请检查安装文件。",
  VPB_DOWN: "VPB 未能连通此节点的 SSH。请检查代理服务或切换协议，未改用直连。",
  SSH_DOWN: "无法建立 SSH 连接，请检查服务器地址、端口和网络。",
  SSH_PROXY: "代理线路连接失败，请检查本机代理和目标。未切换到直连。",
  ROUTE_TIMEOUT: "桌面线路检测超时，请检查网络和线路设置。",
  HOST_KEY: "SSH 主机密钥未受信任或已更改，连接已停止。",
  SSH_KEY: "SSH 密钥登录失败，请检查用户名和密钥，带口令的私钥需先加载到 SSH Agent。",
  TOKEN: "无法读取节点令牌。",
  UNAUTHORIZED: "令牌无效，请检查轮换设置并重启网关。",
  RDP_BUSY: "此节点已有桌面转发，请先断开转发。",
  RDP_ACCOUNT: "无法读取桌面账户。请检查免密 sudo、SSH 密码登录策略及同名账户。",
  RDP_CLOSED: "远程桌面已断开，可重新连接。",
  RDP_USER: "远端用户名格式异常。",
  RDP_CERT: "端口与网关的证书不符或指纹缺失，连接已阻止。",
  RDP_TLS: "RDP 协商或 TLS 握手失败。",
  RDP_UNSUPPORTED: "当前网关未提供桌面状态，请更新网关。",
  RDP_SETUP: "请先在 VPS 安装桌面。",
  RDP_UNAVAILABLE: "桌面服务未就绪，请检查节点配置。",
  RDP_LAUNCH: "无法打开远程桌面客户端。",
  PORT: "本机端口被占用或不在 1024–65535 范围内。",
  PROFILE_BUSY: "槽位正在使用，请稍后再试。",
  PROFILE_CHANGED: "槽位已变更，请刷新后重试。",
  CHECK_RESULT: "令牌已刷新，请先核对操作结果。",
  AUTH_RATE_LIMIT: "请求受到限制，请等待后再试。",
  SSH_ADDRESS: "请输入有效的 IPv4 地址或域名。",
  SSH_USER: "请检查 SSH 用户名。",
  SSH_PORT: "SSH 端口应为 1 至 65535 的整数。",
  SSH_IDENTITY: "请选择可用的本地 SSH 私钥文件，不能使用 .pub 公钥。",
  NODE_CHANGED: "节点状态发生变化，请重新打开设置。",
  SSH_ALIAS: "请输入本机 SSH 配置中的有效别名。",
  INVALID_INPUT: "请检查输入格式。",
  PROXY_CONFIG: "请填写有效的回环代理地址与 SSH 目标。",
  GATEWAY_API_MISSING: "网关缺少所需接口，已暂停重试。请核对节点并升级远端 VAG 服务端后重新连接。",
  NEED_UPDATE: "旧节点不支持安全删除，请更新网关。",
  DISCONNECT_FIRST: "请先断开此节点。",
  CONNECTION: "无法确认结果，请检查网络并刷新。",
  RUN_NOT_FOUND: "任务已不在运行列表。",
};
const time = (t?: number | null) => (t ? new Date(t).toLocaleTimeString("zh-CN", { hour12: false }) : "—");
type Modal = {
  title: string;
  body: ReactNode;
  boxId?: string;
  submit?: (d: FormData) => Promise<boolean>;
  label?: string;
  danger?: boolean;
};
const modeNames: Record<ProxyMode, string> = {
  direct: "SSH 直连",
  desktop: "自定义 · 仅桌面",
  all: "自定义代理",
  vpb: "VPB 加速",
  "vpb-desktop": "VPB · 仅桌面",
};
const phases: Record<VpbPhase, string> = {
  checking: "正在检查 VPB…",
  installing: "正在安装 VPB，可能需要几分钟…",
  importing: "正在导入 VPB…",
  verifying: "正在验证加速线路…",
};
const protocols = { auto: "自动选择", hysteria2: "Hysteria2", anytls: "AnyTLS" };
const transports = { direct: "SSH 直连", vpb: "VPB 加速", custom: "自定义代理" };
function RouteSettings({
  node,
  initialKey,
  initialName,
  generate,
}: {
  node?: NodeConfig;
  initialKey?: string;
  initialName?: string;
  generate: (request: KeyRequest) => void;
}) {
  const [manual, setManual] = useState(!node || !!node.sshUser);
  const [address, setAddress] = useState(node?.sshUser ? node.sshAlias : "");
  const [nickname, setNickname] = useState(node && !node.sshUser ? node.sshAlias : "");
  const [user, setUser] = useState(node?.sshUser ?? "");
  const [port, setPort] = useState(String(node?.sshPort ?? 22));
  const [key, setKey] = useState(node?.identityFile ?? initialKey ?? "");
  const alias = manual ? address : nickname;
  const [refresh, setRefresh] = useState(false);
  const [install, setInstall] = useState(true);
  const bound =
    !!node &&
    isVpb(node) &&
    alias === node.sshAlias &&
    manual === !!node.sshUser &&
    (!manual ||
      (user === node.sshUser && Number(port) === node.sshPort && key === (node.identityFile ?? "")));
  const saved = node ? proxyMode(node) : "direct";
  const [transport, choose] = useState<keyof typeof transports>(
    saved === "direct" ? "direct" : node && isVpb(node) ? "vpb" : "custom",
  );
  const [only, limit] = useState(saved === "desktop" || saved === "vpb-desktop");
  const vpb = transport === "vpb",
    custom = transport === "custom";
  const mode: ProxyMode = vpb
    ? only
      ? "vpb-desktop"
      : "vpb"
    : custom
      ? only
        ? "desktop"
        : "all"
      : "direct";
  return (
    <>
      <div className="segments sshModes" role="group" aria-label="连接方式">
        {[true, false].map((mode) => (
          <button
            type="button"
            key={String(mode)}
            aria-pressed={mode === manual}
            className={mode === manual ? "active" : ""}
            onClick={() => setManual(mode)}
          >
            {mode ? "直接连接" : "SSH 别名"}
          </button>
        ))}
      </div>
      <div className="two">
        <label>
          显示名称
          <input
            autoFocus
            required
            name="name"
            maxLength={48}
            defaultValue={node?.name ?? initialName}
            placeholder="洛杉矶节点"
          />
        </label>
        <label>
          {manual ? "服务器地址" : "SSH 别名"}
          <input
            name="sshAlias"
            required
            value={alias}
            onChange={(e) => (manual ? setAddress : setNickname)(e.target.value.trim())}
            placeholder={manual ? "IPv4 地址或域名" : "demo-server"}
          />
        </label>
      </div>
      {manual ? (
        <div className="manualSsh">
          <div className="two">
            <label>
              SSH 用户名
              <input
                name="sshUser"
                required
                maxLength={64}
                placeholder="例如 ubuntu"
                value={user}
                onChange={(e) => setUser(e.target.value.trim())}
              />
            </label>
            <label>
              SSH 端口
              <input
                name="sshPort"
                required
                type="number"
                min="1"
                max="65535"
                value={port}
                onChange={(e) => setPort(e.target.value)}
              />
            </label>
          </div>
          <div className="identityRow">
            <span>SSH 私钥</span>
            <button
              type="button"
              title={key || "使用 OpenSSH 默认密钥或 SSH Agent"}
              onClick={async () => {
                const result = await window.vag.call("pickIdentity");
                if (result.path) setKey(result.path);
              }}
            >
              <FolderOpen />
              <span>{key ? key.split(/[\\/]/).pop() : "选择文件"}</span>
            </button>
            <button type="button" className="plain newKey" onClick={() => generate({ attach: setKey })}>
              <KeyRound />
              生成
            </button>
            {key ? (
              <>
                <input type="hidden" name="identityFile" value={key} />
                <button type="button" className="icon" title="使用默认密钥" onClick={() => setKey("")}>
                  <X />
                </button>
              </>
            ) : (
              <small>可用默认密钥</small>
            )}
          </div>
          <small>首次保存时核对 SSH 主机指纹。私钥仅在本机使用。</small>
        </div>
      ) : (
        <small>使用本机 ~/.ssh/config 中的别名与已信任的主机密钥。</small>
      )}
      <div className="routeSettings">
        <div className="segments" role="group" aria-label="SSH 线路">
          {(Object.keys(transports) as (keyof typeof transports)[]).map((key) => (
            <button
              type="button"
              key={key}
              aria-pressed={transport === key}
              className={transport === key ? "active" : ""}
              onClick={() => choose(key)}
            >
              {transports[key]}
            </button>
          ))}
        </div>
        <input type="hidden" name="proxyMode" value={mode} />
        {mode === "direct" ? (
          <small>不启用 VAG 的代理。</small>
        ) : (
          <>
            <div className={vpb ? "two" : ""}>
              {vpb && (
                <label>
                  加速协议
                  <select name="vpbProtocol" defaultValue={node?.vpbProtocol ?? "auto"}>
                    <option value="auto">自动 · 优先 Hysteria2</option>
                    <option value="hysteria2">Hysteria2 · UDP</option>
                    <option value="anytls">AnyTLS · TCP</option>
                  </select>
                </label>
              )}
              <label>
                加速范围
                <select
                  aria-label="加速范围"
                  value={only ? "desktop" : "all"}
                  onChange={(e) => limit(e.target.value === "desktop")}
                >
                  <option value="all">桌面、网关和授权盒</option>
                  <option value="desktop">仅远程桌面</option>
                </select>
              </label>
            </div>
            {vpb && (
              <div className="vpbNote">
                <ShieldCheck />
                <div>
                  <b>{bound ? "已绑定此节点的 VPB" : "连接此节点的 VPB"}</b>
                  <small>通过 SSH 和免密 sudo 读取配置，凭据加密保存在本机。</small>
                  {bound && (
                    <label className="reimport">
                      <input
                        type="checkbox"
                        name="refreshVpb"
                        checked={refresh}
                        onChange={(e) => setRefresh(e.target.checked)}
                      />
                      保存时重新导入
                    </label>
                  )}
                  {(!bound || refresh) && (
                    <>
                      <label className="reimport">
                        <input
                          type="checkbox"
                          name="installVpb"
                          checked={install}
                          onChange={(e) => setInstall(e.target.checked)}
                        />
                        未安装时自动在 VPS 上安装 VPB
                      </label>
                      {install && (
                        <details className="installOptions">
                          <summary>安装选项 · 默认 TCP / UDP 443</summary>
                          <div className="two">
                            <label>
                              VPS 公网 IPv4
                              <input name="installAddress" maxLength={15} placeholder="默认取 SSH 目标地址" />
                            </label>
                            <label>
                              服务端口
                              <input type="number" min="1" max="65535" name="installPort" placeholder="443" />
                            </label>
                          </div>
                          <small>新安装会启用开机自启。请在云防火墙放行所选端口。</small>
                        </details>
                      )}
                    </>
                  )}
                </div>
              </div>
            )}
            <small>{only ? "网关和授权盒不加速。" : ""}加速失败时不会自动直连。</small>
          </>
        )}
      </div>
      <div className="two" hidden={!custom}>
        <label>
          本机 SSH 代理
          <input
            name="sshProxyUrl"
            disabled={!custom}
            required={custom}
            defaultValue={node?.sshProxyUrl}
            placeholder="http://127.0.0.1:7897"
          />
        </label>
        <label>
          代理目标（可选）
          <input
            name="sshProxyTarget"
            disabled={!custom}
            defaultValue={node?.sshProxyTarget}
            placeholder="默认使用 SSH 目标"
          />
        </label>
      </div>
    </>
  );
}
function App() {
  const [updatingApp, setUpdatingApp] = useState(false);
  const [nodes, setNodes] = useState<View[]>([]),
    [selected, select] = useState(""),
    [modal, setModal] = useState<Modal>(),
    [toast, message] = useState(""),
    [folded, setFolded] = useState(false),
    [manage, setManage] = useState(false),
    [tab, setTab] = useState(0),
    [menu, setMenu] = useState(""),
    [phase, setPhase] = useState<VpbPhase>(),
    [saving, setSaving] = useState(false),
    [now, clock] = useState(Date.now());
  const [keyRequest, setKeyRequest] = useState<KeyRequest>();
  const [connectionId, setConnectionId] = useState("");
  const [updatesId, setUpdatesId] = useState("");
  const updatingNode = nodes.find(n => n.config.id === updatesId);
  const [init, setInit] = useState<{ id: string; auto: boolean }>();
  const initializing = nodes.find((n) => n.config.id === init?.id);
  const timer = useRef<number>(0);
  const view = nodes.find((n) => n.config.id === selected) ?? nodes[0],
    node = view?.config,
    online = view?.state === "online";
  const info = view?.info,
    rdp = view?.rdp,
    d = info?.desktop,
    desktopUnknown = !rdp && view?.desktopAvailable === undefined && !d,
    gatewayOnly = !rdp && (view?.desktopAvailable ?? (d ? d.status !== "unconfigured" : undefined)) === false,
    profiles = view?.profiles,
    runs = view?.runs;
  useEffect(() => {
    if (!node || !desktopUnknown || init || updatesId || view.state !== "offline") return;
    const timer = window.setTimeout(() => void window.vag.call("discoverDesktop", { id: node.id }), 350);
    return () => window.clearTimeout(timer);
  }, [node?.id, desktopUnknown, init, updatesId, view?.state]);
  const popup = (v: string) => {
    message(v);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => message(""), 4500);
  };
  async function call(op: Operation, a: Record<string, unknown> = {}) {
    const result = await window.vag.call(op, op === "save" || op === "quit" ? a : { id: node?.id, ...a });
    if (!result.ok && result.error !== "DECLINED")
      popup(errors[result.error!] ?? "操作未完成 · " + result.error);
    if (result.id) select(result.id);
    if (op === "save" && result.ok && result.id && !a.id) setInit({ id: result.id, auto: true });
    if (result.ok && op === "cancel") popup("已请求中止，正在等待任务退出。");
    if (result.ok && ["setup", "copy", "diagnose"].includes(op)) popup("已复制到本机剪贴板");
    return result.ok;
  }
  useEffect(() => {
    const off = window.vag.listen((e) => {
      if (e.type === "vpbProgress") setPhase(e.phase);
      if (e.type === "nodes") setNodes(e.nodes);
      if (e.type === "openDesktop") {
        setModal(undefined);
        select(e.id);
        setManage(false);
      }
    });
    void window.vag.call("init");
    const i = setInterval(() => clock(Date.now()), 1000);
    return () => {
      off();
      clearInterval(i);
    };
  }, []);
  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || keyRequest) return;
      if (menu) setMenu("");
      else if (!saving) setModal(undefined);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [menu, saving, keyRequest]);
  function edit(n?: NodeConfig, initialKey?: string, initialName?: string) {
    setModal({
      title: n ? "节点设置" : "添加节点",
      label: "保存节点",
      body: (
        <>
          <RouteSettings
            node={n}
            initialKey={initialKey}
            initialName={initialName}
            generate={setKeyRequest}
          />
          <details className="advancedRoute" open={!!(n?.clientProxyUrl || n?.rdpLocalPort)}>
            <summary>高级设置 · 网页代理与 RDP 端口</summary>
            <label>
              本机隔离登录的网页代理
              <input
                name="clientProxyUrl"
                defaultValue={n?.clientProxyUrl}
                placeholder="留空时使用独立 SSH 动态转发"
              />
            </label>
            <label>
              RDP 本地端口
              <input
                type="number"
                min="1024"
                max="65535"
                name="rdpLocalPort"
                defaultValue={n?.rdpLocalPort}
                placeholder="留空自动分配，固定端口可用于 Windows App"
              />
            </label>
          </details>
          {n && (
            <button
              type="button"
              className="danger plain"
              onClick={() =>
                setModal({
                  title: "移除此节点？",
                  body: "仅移除本机配置，保留 VPS 上的所有数据。",
                  danger: true,
                  submit: () => call("remove"),
                })
              }
            >
              <Trash2 />
              移除本机节点
            </button>
          )}
        </>
      ),
      submit: (f) =>
        call("save", {
          ...Object.fromEntries(f),
          ...(f.has("sshPort") ? { sshPort: Number(f.get("sshPort")) } : {}),
          // Ignore unfinished edits in the hidden proxy fields. Keep saved settings for this alias.
          ...(f.has("installVpb")
            ? {
                installVpb: true,
                installAddress: String(f.get("installAddress") ?? "").trim() || undefined,
                installPort: f.get("installPort") ? Number(f.get("installPort")) : 443,
              }
            : {}),
          ...(f.has("refreshVpb") ? { refreshVpb: true } : {}),
          ...(!f.has("sshProxyUrl")
            ? {
                sshProxyUrl:
                  n?.sshAlias === f.get("sshAlias") &&
                  (n?.sshUser ?? null) === f.get("sshUser") &&
                  (n?.sshPort ?? 0) === Number(f.get("sshPort"))
                    ? n?.sshProxyUrl
                    : undefined,
                sshProxyTarget:
                  n?.sshAlias === f.get("sshAlias") &&
                  (n?.sshUser ?? null) === f.get("sshUser") &&
                  (n?.sshPort ?? 0) === Number(f.get("sshPort"))
                    ? n?.sshProxyTarget
                    : undefined,
              }
            : {}),
          id: n?.id,
          rdpLocalPort: f.get("rdpLocalPort") ? Number(f.get("rdpLocalPort")) : undefined,
        }),
    });
  }
  function create() {
    setModal({
      title: "新建账号槽位",
      label: "创建槽位",
      body: (
        <>
          <p>
            {node.name} · {node.sshAlias}
          </p>
          <ProfileFields id={node.id} info={info!} errors={errors} names={names} />
        </>
      ),
      submit: (f) => {
        if (f.has("pending")) return Promise.resolve(false);
        if (!f.has("apiKey")) return call("create", Object.fromEntries(f));
        return call("apiCreate", { profile: f.get("profile"), baseUrl: String(f.get("baseUrl")).trim(),
          apiKey: String(f.get("apiKey")).trim(), model: String(f.get("model")).trim() });
      },
    });
  }
  function confirmChange(op: "clear" | "logout" | "delete", p: ProfileSummary) {
    const title = { clear: "清理浏览器缓存", logout: "登出并保留槽位", delete: "永久删除槽位" }[op];
    setModal({
      title,
      label: title,
      danger: true,
      body: (
        <>
          <b>
            {node.name} · {node.sshAlias} / {p.id} · {names[p.cli]}
          </b>
          <p>
            {
              {
                clear: "仅清理此槽位的 Chrome 数据，保留 CLI 凭据。",
                logout: "清除 CLI 凭据和浏览器缓存，保留会话文件。",
                delete: "将永久删除该槽位的凭据、缓存和全部会话文件。此操作无法撤销。",
              }[op]
            }
          </p>
          {op === "delete" && (
            <label>
              输入 {p.id} 确认删除
              <input required name="confirmation" pattern={p.id} />
            </label>
          )}
        </>
      ),
      submit: (f) => call(op, { key: profileKey(p), ...Object.fromEntries(f) }),
    });
  }
  const route = view?.desktopCheck;
  const checking = route?.status === "checking";
  const recent = route && !checking && now - route.at < 60000 ? route : undefined;
  const lastProtocol = recent?.status === "ok" ? recent.protocol : undefined;
  const routeError = recent?.status === "failed" ? recent.code : undefined;
  const gatewayRoute = node ? lineName(node, "gateway") : "直连";
  const desktopRoute = node ? lineName(node, "desktop") : "直连";
  function openBox() {
    setTab(0);
    setModal({ title: "轻量授权盒", body: null, boxId: node.id });
    void call(online ? "refresh" : "connect");
  }
  const count = nodes.filter((n) => n.state === "online").length;
  return (
    <div className={"shell" + (folded ? " folded" : "")} onClick={() => setMenu("")}>
      <WindowBar folded={folded} toggle={() => setFolded((f) => !f)} />
      <aside id="nodes">
        <div className="brand">
          <span className="logo">
            <Monitor />
          </span>
          <span>VAG Desktop</span>
        </div>
        <div className="caption">
          节点 <small>{nodes.length}</small>
          <button title="添加节点" className="icon" onClick={() => edit()}>
            <Plus />
          </button>
        </div>
        <nav>
          {nodes.map((n) => (
            <button
              className={"node " + (node === n.config ? "selected" : "")}
              key={n.config.id}
              onClick={() => {
                select(n.config.id);
                setManage(false);
                setTab(0);
              }}
            >
              <span className="serverGlyph">{n.rdp?.embedded ? <Monitor /> : <Server />}</span>
              <span className="nodeLabel" title={n.config.name + " · " + n.config.sshAlias}>
                {n.config.name}
                <small>{n.rdp?.embedded ? "桌面会话" : modeNames[proxyMode(n.config)]}</small>
              </span>
              <i className={n.state} title={labels[n.state]} />
            </button>
          ))}
          {nodes.length === 0 && <p className="noNodes">尚未添加节点</p>}
        </nav>
        <button className="add plain" onClick={() => edit()}>
          <CirclePlus />
          添加节点
        </button>
        <button className="add plain keyEntry" onClick={() => setKeyRequest({})}>
          <KeyRound />
          生成 SSH 密钥对
        </button>
        <button className="add plain keyEntry" disabled={updatingApp} title="检查 VAG Desktop 的 GitHub 正式版"
          onClick={() => setUpdatingApp(true)}>
          <RefreshCw />
          检查更新
        </button>
        <div className="railFoot">
          <span>
            <i className={count ? "online" : "offline"} /> {count} / {nodes.length} 在线
          </span>
          <button
            title="退出应用"
            className="icon"
            onClick={() =>
              setModal({
                title: "退出 VAG Desktop？",
                body: "关闭全部托管隧道与登录窗口，保留远端槽位。",
                submit: () => call("quit"),
              })
            }
          >
            <Power />
          </button>
        </div>
      </aside>
      {!node ? (
        <main className="welcome center">
          <div className="welcomeArt">
            <MonitorUp />
          </div>
          <h2>连接你的远程桌面</h2>
          <p>使用服务器地址或 SSH 别名添加节点。</p>
          <button className="primary" onClick={() => edit()}>
            <Plus />
            添加节点
          </button>
        </main>
      ) : rdp?.embedded && !manage ? (
        <DesktopPane key={node.id} view={view} covered={!!modal || updatingApp} back={() => setManage(true)} />
      ) : (
        <main className="dashboard" key={node.id}>
          <header className="pageTop">
            <div>
              <h1 title={node.name}>{node.name}</h1>
              <span className="badge">
                <i className={view.state} />
                {labels[view.state]}
              </span>
            </div>
            <div>
              <button
                className="plain"
                disabled={!!rdp || view.state === "connecting" || view.state === "retry"}
                onClick={() => setInit({ id: node.id, auto: false })}
                title="检查并部署节点"
              >
                <Server />
                初始化
              </button>
              <button className="plain updateEntry" title="检查 VAG 服务端和 VPB 更新"
                disabled={!!rdp || view.state === "connecting" || view.state === "retry"}
                onClick={() => setUpdatesId(node.id)}>
                <Download /><span>节点更新</span>
              </button>
              <button className="icon" title="连接信息 · 复制令牌或导入 CoWork" aria-label="连接信息" onClick={() => setConnectionId(node.id)}>
                <Cable />
              </button>
              <button className="icon" title="刷新节点" onClick={() => call("refresh")}>
                <RefreshCw />
              </button>
              <button className="icon" title="复制脱敏诊断" onClick={() => call("diagnose")}>
                <Copy />
              </button>
              <button
                className="icon"
                title="节点设置"
                onClick={() => {
                  if (view.state !== "offline" || rdp) popup("请先断开节点再编辑设置");
                  else edit(node);
                }}
              >
                <Settings2 />
              </button>
              {view.state === "offline" ? (
                <button className="gateway" onClick={() => call("connect")}>
                  <Cable />
                  连接网关
                </button>
              ) : (
                <button
                  onClick={() =>
                    setModal({
                      title: "断开 " + node.name + "？",
                      body: "将关闭该节点的网关转发、远程桌面转发和登录窗口，保留远端桌面会话与槽位。",
                      submit: () => call("disconnect"),
                    })
                  }
                >
                  断开
                </button>
              )}
            </div>
          </header>
          {[...new Set([view.error, view.desktopError, routeError])].map(
            (code) =>
              code && (
                <div className="warning" key={code}>
                  <TriangleAlert />
                  {errors[code] || code}
                  {(code === "SSH_PROXY" || code.startsWith("VPB_")) &&
                    ["desktop", "vpb-desktop"].includes(proxyMode(node)) &&
                    "可单独使用轻量授权盒。"}
                </div>
              ),
          )}
          <section className="overview">
            <div className="hero">
              <div className="heroText">
                <div>
                  <ShieldCheck /> <span title={node.sshAlias}>SSH · {node.sshAlias}</span>
                  <span className="separator">/</span>
                  {modeNames[proxyMode(node)]}
                  {isVpb(node) && (
                    <span
                      className="protocol"
                      title={
                        view.vpbActive
                          ? "当前协议"
                          : lastProtocol
                            ? "最近一次检测使用的协议"
                            : "已保存的协议偏好"
                      }
                    >
                      {!view.vpbActive && lastProtocol ? "上次检测 · " : ""}
                      {protocols[view.vpbActive ?? lastProtocol ?? node.vpbProtocol ?? "auto"]}
                    </span>
                  )}
                </div>
                <h2>
                  {desktopUnknown ? "连接节点" : gatewayOnly ? "轻量授权盒" : rdp?.embedded
                    ? "桌面会话"
                    : rdp?.stage === "opened"
                      ? "已唤起远程桌面"
                      : rdp?.port
                        ? "安全转发已开启"
                        : "远程桌面"}
                </h2>
                <p>
                  {desktopUnknown ? "可直接打开桌面，或使用轻量授权盒登录 CLI。" : gatewayOnly ? "在远端浏览器中登录 CLI，无需安装远程桌面。" : rdp?.port
                    ? "127.0.0.1:" + rdp.port + " · TLS 已核验"
                    : online
                      ? d
                        ? desktop[d.status]
                        : "网关未报告桌面能力"
                      : "连接时自动核验 SSH 主机与 RDP 证书"}
                </p>
                <div>
                  {gatewayOnly ? (
                    <button className="primary" disabled={view.state === "connecting" || view.state === "retry"} onClick={openBox}>
                      <PanelTop />
                      {online ? "选择账号槽位" : "连接并打开授权盒"}
                    </button>
                  ) : rdp?.embedded ? (
                    <>
                      <button className="primary" onClick={() => setManage(false)}>
                        <Monitor />
                        返回桌面
                      </button>
                      <button onClick={() => call("endRdp")}>断开桌面</button>
                    </>
                  ) : rdp?.port ? (
                    <>
                      <button className="primary" onClick={() => call("copy")}>
                        <Copy />
                        复制地址
                      </button>
                      <button onClick={() => call("endRdp")}>断开转发</button>
                    </>
                  ) : (
                    <>
                      <button
                        className="primary"
                        disabled={!!rdp || view.state === "connecting" || (online && !d?.ready)}
                        onClick={() => {
                          setManage(false);
                          void call("rdp");
                        }}
                      >
                        <Monitor />
                        {rdp ? "正在核验…" : view.state === "connecting" ? "正在连接…" : "打开远程桌面"}
                      </button>
                      {desktopUnknown ? (
                        <button disabled={view.state === "connecting"} onClick={openBox}>
                          <PanelTop /> 轻量授权盒
                        </button>
                      ) : <button
                        disabled={!!rdp}
                        title="使用系统客户端，需要自行输入远端账户密码"
                        onClick={() => call("external")}
                      >
                        <ArrowUpRight /> 外部客户端
                      </button>}
                      {node.rdpLocalPort && (
                        <button disabled={!!rdp} onClick={() => call("forward")}>
                          仅开启转发
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            </div>
            <div className="metadata">
              <div title={info?.timezone}>
                <Clock3 />
                <span>所在时区</span>
                <strong>{info?.timezone || "待获取"}</strong>
              </div>
              {gatewayOnly ? (
                <>
                  <div>
                    <Gauge />
                    <span>网关 · {gatewayRoute}</span>
                    <strong>{online && view.gatewayMs ? view.gatewayMs + " ms" : labels[view.state]}</strong>
                  </div>
                  <button className="metric" disabled={view.state === "connecting" || view.state === "retry"}
                    onClick={() => setInit({ id: node.id, auto: false })}>
                    <Monitor />
                    <span>远程桌面 · 可选</span>
                    <strong>检查与安装</strong>
                    <ChevronRight />
                  </button>
                </>
              ) : (
                <>
              <button
                className="metric"
                disabled={checking}
                onClick={() => call("checkRoute")}
                title={
                  "检测桌面 SSH 线路，取三次往返的中位数" +
                  (route && !checking ? " · 上次检测 " + time(route.at) : "")
                }
              >
                <Gauge />
                <span>
                  桌面 · {desktopRoute}
                  {rdp?.port ? " · 已连接" : ""}
                </span>
                <strong aria-live="polite" className={routeError ? "danger" : ""}>
                  {checking
                    ? "检测中…"
                    : recent?.status === "ok"
                      ? recent.ms + " ms · 重新检测"
                      : routeError
                        ? "失败 · 重试"
                        : "检测线路"}
                </strong>
                <ChevronRight />
              </button>
              <button className="metric" onClick={openBox} title="只传输 VPS 浏览器画面，无需打开远程桌面">
                <PanelTop />
                <span>轻量授权盒 · {gatewayRoute}</span>
                <strong>
                  {online && info?.browser && info.browser.status !== "stopped"
                    ? (info.browser.profileId ?? "使用中")
                    : "选择槽位"}
                </strong>
                <ChevronRight />
              </button>
                </>
              )}
            </div>
          </section>
          {online && d && d.status !== "unconfigured" && !d.ready && <div className="warning">{d.detail}</div>}
          <div className="box">
            <div className="tabs">
              <div className="segments" role="group" aria-label="节点管理">
                {["账号槽位", "活跃任务", "节点信息"].map((s, i) => (
                  <button
                    key={i}
                    onClick={() => {
                      setTab(i);
                      if (online && i === 0) void call("refresh");
                    }}
                    aria-pressed={i === tab}
                    className={i === tab ? "active" : ""}
                  >
                    {s} {i < 2 && info && <small>{(i ? runs : profiles)?.length ?? "—"}</small>}
                  </button>
                ))}
              </div>
              {tab === 2 && online && gatewayOnly && (
                <button onClick={() => call("setup")}><Copy />复制桌面安装命令</button>
              )}
              {tab === 0 && online && (
                <button onClick={create}>
                  <Plus />
                  新建槽位
                </button>
              )}
            </div>
            <div className="items">
              {!info ? (
                <div className="empty">
                  <span className="emptyIcon">
                    {tab === 0 ? <UserRound /> : tab === 1 ? <Activity /> : <Layers3 />}
                  </span>
                  <b>
                    {view.state === "connecting"
                      ? "正在连接网关…"
                      : ["连接后管理账号槽位", "连接后查看活跃任务", "连接后查看节点信息"][tab]}
                  </b>
                  <small>
                    {
                      [
                        "查看登录状态，管理远端的 CLI 账号。",
                        "查看此节点上正在运行的任务。",
                        "查看网关信息和已安装的 CLI。",
                      ][tab]
                    }
                  </small>
                  {view.state !== "connecting" && (
                    <button className="link plain" onClick={() => call("connect")}>
                      连接网关
                      <ChevronRight />
                    </button>
                  )}
                </div>
              ) : tab === 0 ? (
                <>
                  {profiles?.length ? (
                    profiles.map((p) => {
                      const k = profileKey(p),
                        auth = view.auth[k],
                        busy = p.busy || !!p.activeRunIds.length;
                      return (
                        <div className="row" key={k}>
                          <div className="tile">
                            <UserRound />
                          </div>
                          <div className="grow">
                            <b>
                              {p.id} · {names[p.cli]}
                            </b>
                            <small>
                              {busy ? "使用中 · " : ""}
                              {p.apiModel ? "API · " + p.apiModel : p.hasBrowserCache ? "有浏览器缓存" : "无浏览器缓存"}
                            </small>
                          </div>
                          <div className="grow">
                            <span>
                              {!online ? "状态待核实" : auth ? authLabels[auth.status] : "尚未核验"}{" "}
                              {auth?.accountHint}
                            </span>
                            <small>{time(auth?.updatedAt)}</small>
                          </div>
                          <button disabled={!online || busy} onClick={() => call("auth", { key: k })}>
                            核验
                          </button>
                          {!p.apiModel && <button disabled={!online || busy} onClick={() => call("remote", { key: k })}>
                            授权盒登录
                          </button>}
                          <div className="relative">
                            <button
                              title="更多操作"
                              disabled={!online || busy}
                              className="icon"
                              onClick={(e) => {
                                e.stopPropagation();
                                setMenu(menu === k ? "" : k);
                              }}
                            >
                              <MoreHorizontal />
                            </button>
                            {menu === k && (
                              <div className="popover">
                                {!p.apiModel && <button onClick={() => call("proxy", { key: k })}>本机隔离登录</button>}
                                <button onClick={() => confirmChange("clear", p)}>清理浏览器缓存</button>
                                <button onClick={() => confirmChange("logout", p)}>
                                  <LogOut />
                                  登出
                                </button>
                                <button className="danger" onClick={() => confirmChange("delete", p)}>
                                  <Trash2 />
                                  删除槽位
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })
                  ) : (
                    <div className="empty">
                      <span className="emptyIcon">
                        <UserRoundPlus />
                      </span>
                      <b>暂无账号槽位</b>
                      <small>创建槽位后，可在 VPS 或本机隔离浏览器中登录。</small>
                    </div>
                  )}
                </>
              ) : tab === 1 ? (
                <>
                  {runs?.length ? (
                    runs.map((r) => {
                      const cancelling = view.cancelling.includes(r.runId + ":" + r.startedAt);
                      return (
                        <div key={r.runId} className="row">
                          <Activity />
                          <div className="grow">
                            <b>
                              {r.profileId} · {names[r.cli]}
                            </b>
                            <small>
                              {r.runId} / {r.workspaceMode}
                            </small>
                          </div>
                          <span>{Math.max(0, Math.floor((now - r.startedAt) / 1000))} 秒</span>
                          <button
                            className="danger"
                            disabled={!online || cancelling}
                            onClick={() =>
                              setModal({
                                title: "中止任务？",
                                body: node.name + " / " + r.profileId + " / " + r.runId,
                                danger: true,
                                submit: () => call("cancel", { runId: r.runId, startedAt: r.startedAt }),
                              })
                            }
                          >
                            {!online ? "待核实" : cancelling ? "正在中止" : "中止任务"}
                          </button>
                        </div>
                      );
                    })
                  ) : (
                    <div className="empty">
                      <span className="emptyIcon">
                        <Activity />
                      </span>
                      <b>当前没有活跃任务</b>
                    </div>
                  )}
                </>
              ) : (
                <>
                  {info.runners.map((r) => (
                    <div className="row" key={r.cli}>
                      <FolderOpen />
                      <b className="grow">{names[r.cli]}</b>
                      {r.available ? (r.version ?? "可用") : r.unavailableReason === "not-found" ? "未找到入口" :
                        r.unavailableReason === "probe-failed" ? "启动检测失败" : "暂不可用"}
                    </div>
                  ))}
                  <div className="row">
                    VAG {info.gatewayVersion} · 协议 v{info.protocolVersion} · {info.buildId ?? "旧版网关"} ·{" "}
                    {info.capabilities?.join(" / ")}
                  </div>
                </>
              )}
            </div>
          </div>
          <footer>
            <span title={gatewayOnly ? "授权页面在远端节点中打开" : "内嵌桌面使用专用账户自动登录，外部客户端需手动登录。"}>
              <ShieldCheck />
              {gatewayOnly ? "远端浏览器授权" : "内嵌桌面自动登录"}
            </span>
            <span title="网关请求耗时包含服务端处理时间">
              {!gatewayOnly && online && view.gatewayMs && "网关 · " + gatewayRoute + " " + view.gatewayMs + " ms · "}
              {view.last
                ? (online ? "更新于 " : "数据已过期 · ") + time(view.last)
                : "关闭窗口后保留托盘连接"}
            </span>
          </footer>
        </main>
      )}
      {connectionId && node?.id === connectionId && <ConnectionPanel key={node.id} node={node} errors={errors} close={() => setConnectionId("")} />}
      {modal && (
        <div className="mask" inert={!!keyRequest}>
          <form
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-label={modal.title}
            onSubmit={async (e) => {
              e.preventDefault();
              if (saving) return;
              setSaving(true);
              try {
                if (await modal.submit?.(new FormData(e.currentTarget))) setModal(undefined);
              } finally {
                setPhase(undefined);
                setSaving(false);
              }
            }}
          >
            <header>
              <h3>{modal.title}</h3>
              <button
                className="icon"
                title="关闭"
                type="button"
                disabled={saving}
                onClick={() => setModal(undefined)}
              >
                <X />
              </button>
            </header>
            {modal.boxId === undefined ? (
              <div className="modalBody" inert={saving}>
                {modal.body}
              </div>
            ) : (
              modal.boxId === node?.id && (
                <>
                  <small>
                    {node.name} · 网关{gatewayRoute}。在 VPS 上打开浏览器，仅传输授权画面。
                  </small>
                  {!online ? (
                    <p>
                      {view.state === "connecting"
                        ? "正在连接网关…"
                        : (errors[view.error ?? ""] ?? "等待网关连接")}
                    </p>
                  ) : (
                    <>
                      {profiles?.some(p => !p.apiModel) ? (
                        profiles.filter(p => !p.apiModel).map((p) => (
                          <button
                            className="boxChoice"
                            type="button"
                            key={profileKey(p)}
                            disabled={p.busy || !!p.activeRunIds.length}
                            onClick={() => {
                              setModal(undefined);
                              void call("remote", { key: profileKey(p) });
                            }}
                          >
                            <UserRound />
                            <b>{p.id}</b>
                            <small>
                              {names[p.cli]}
                              {p.busy || !!p.activeRunIds.length ? " · 使用中" : ""}
                            </small>
                            <ChevronRight />
                          </button>
                        ))
                      ) : (
                        <p>没有需要网页登录的槽位。API 槽位无需打开授权盒。</p>
                      )}
                      <button type="button" onClick={create}>
                        <Plus />
                        新建槽位
                      </button>
                    </>
                  )}
                </>
              )
            )}
            {!modal.boxId && (
              <div className="right">
                <button type="button" disabled={saving} onClick={() => setModal(undefined)}>
                  取消
                </button>
                <button className={modal.danger ? "red" : "primary"} disabled={saving}>
                  {saving ? (phase ? phases[phase] : "处理中…") : (modal.label ?? "确认")}
                </button>
              </div>
            )}
          </form>
        </div>
      )}
      {updatingApp && <UpdateDialog close={() => setUpdatingApp(false)} />}
      {updatingNode && (
        <NodeUpdates install={() => {
          setInit({ id: updatesId, auto: false });
          setUpdatesId("");
        }} key={updatesId} view={updatingNode} errors={errors} close={() => setUpdatesId("")} />
      )}
      {init && initializing && (
        <Initialize
          key={init.id}
          node={initializing.config}
          auto={init.auto}
          errors={errors}
          close={() => setInit(undefined)}
        />
      )}
      {keyRequest && (
        <GenerateKey
          close={() => setKeyRequest(undefined)}
          inline={!!keyRequest.attach}
          useKey={(path, name) => {
            if (keyRequest.attach) keyRequest.attach(path);
            else edit(undefined, path, name);
            setKeyRequest(undefined);
          }}
        />
      )}
      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
    </div>
  );
}
createRoot(document.getElementById("root")!).render(location.hash === "#login" ? <LoginWindow /> : <App />);
