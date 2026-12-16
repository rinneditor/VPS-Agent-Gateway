# VAG 服务端与插件接入

VAG 为 CoWork 等桌面 Agent 插件提供回环 HTTP/SSE 接口。插件通过 SSH 控制 VPS 上的 Claude Code、Codex 和 Antigravity（`agy`），可选择远端授权盒或本机隔离窗口完成 OAuth，也可把工具调用交给桌面端 MCP 桥。服务使用 TypeScript 和 Node.js 22，生产 JavaScript 依赖为零。

```text
桌面插件 ── SSH -L ──► VAG API :8000 ──► 每个 profile 的原生 CLI
隔离浏览器 ─ 本机代理或独立 SSH -D ─► 同一 VPS ─► OAuth 站点
桌面 MCP ◄── SSH -R ◄── 每轮 CLI 读取 VPS 的 127.0.0.1:19000–19999
```

每个槽位有独立的凭据 HOME、Chrome 数据目录、临时目录和默认工作目录。远端登录成功后默认清除 Chrome 缓存，CLI 登录凭据继续保存在槽位 HOME 中。临时配置和附件随操作清理，服务重启时回收残留的运行目录。选择 `vps-workspace` 时，工作目录来自 `~/.vag/workspaces/`，可通过 `permissionMode` 选择 `plan`、`default` 或 `auto`。原生 CLI 以运行 VAG 的系统账户权限执行。

## 本地构建与验证

```sh
npm ci
npm run typecheck
npm run build
npm test
node dist/vag.mjs --help
```

构建生成可单独拷贝运行的 `dist/vag.mjs`，以及供插件导入的 `vps-agent-gateway/protocol` 和 `vps-agent-gateway/client`。本地测试使用真实回环 HTTP 和测试子进程。浏览器和登录的测试替身可在 Windows 上运行。

```sh
export VAG_TOKEN="$(node -p 'require("node:crypto").randomBytes(32).toString("base64url")')"
node dist/vag.mjs serve --host 127.0.0.1 --port 8000
node dist/vag.mjs doctor
```

也可以用 `--token-file` 指向一份权限为 `0600`、只含令牌的文件。`--home` 或 `VAG_HOME` 可指定专用数据目录。`--tz` 或 `VAG_TZ` 可指定 IANA 时区。`VAG_LOCAL_PATH_POLICY` 默认为 `sanitize`，也可设为 `reject`。`VAG_MIN_RUN_INTERVAL_MS` 默认为 500，`VAG_MAX_CONCURRENT_RUNS` 和 `VAG_MAX_GLOBAL_RUNS` 分别默认为 1 和 4。

## Ubuntu 原生安装

在 Ubuntu 22.04、24.04 或 26.04 的 amd64 主机上，以用于运行 VAG 的普通 sudo 用户执行。先按上节构建，再运行安装脚本。预先安装要使用的 Agent CLI。

```sh
bash scripts/install.sh
systemctl --user status vag
```

脚本复用可用的 `/usr/bin/node` 或安装 Node.js 22，在无 Swap 时补齐 2 GiB，安装 Chrome、Xvfb 和授权页面的 CJK 字体，随后启用用户级 systemd 服务与 linger。服务令牌位于 `~/.vag/env`，重跑安装脚本会保留已有令牌。

### 可选原生 RDP 桌面

需要完整桌面时，用运行 VAG 的普通用户安装。全新安装使用以下命令。

```sh
bash scripts/install.sh --with-desktop
```

已有安装可单独运行桌面配置，再查看状态。

```sh
node ~/.vag/bin/vag.mjs desktop setup
node ~/.vag/bin/vag.mjs desktop status --json
```

桌面使用 xrdp、xorgxrdp 和 XFCE，RDP 监听 VPS 上的 `127.0.0.1:3389`。会话从 X 显示号 `:20` 起分配。安装器保留自定义 `~/.xsession`，可用 `--force-xsession` 安装 VAG 的 XFCE 启动脚本。可用 `--no-compositor-disable` 保留 XFCE 的合成设置。在无人值守环境使用 `--non-interactive`，并预先配置所需的 sudo 权限。设置 `VAG_DESKTOP_NO_SUDO=1` 可禁用安装器的 sudo 辅助。

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:13389:127.0.0.1:3389 user@your-vps
```

在 Windows 打开 `mstsc /v:127.0.0.1:13389`，使用 VPS 上的普通用户登录 Xorg 会话。需要密码时，用该账号在 VPS 的交互终端运行 `passwd`，再把 PAM 密码输入 RDP 客户端。指纹核验见 [原生 RDP 连接规范](PROTOCOL-v1.md#原生-rdp-桌面)。

轮换服务令牌时，以 VAG 用户执行以下命令。`token rotate` 在原目录原子更新 `VAG_TOKEN`，保留 `VAG_TZ` 等设置。客户端使用环境文件中的新令牌。

```sh
node ~/.vag/bin/vag.mjs token rotate
systemctl --user restart vag
```

`--home` 可选择数据目录，`--env-file` 可指定 systemd 使用的环境文件。Linux 上替换后的环境文件权限为 `0600`。

## 插件对接

```sh
ssh -N -o ExitOnForwardFailure=yes -o Compression=no -o ControlPath=none \
  -L 127.0.0.1:18000:127.0.0.1:8000 \
  -R 127.0.0.1:19000:127.0.0.1:18101 \
  user@your-vps
```

两种登录模式都可用回环代理加速 SSH。将本机 HTTP CONNECT 或 SOCKS5 代理配置为 `ProxyCommand`，由代理服务器连接 VPS 的 SSH 端口。回环代理前端可以是 Clash 提供的 Hysteria2 或 AnyTLS 443 节点。代理服务与 SSH 同在一台 VPS 时，在该 VPS 的 `/etc/hosts` 添加 `127.0.0.1 vag-ssh.internal`，把 SSH 连接目标设为 `vag-ssh.internal`，由 VPS 上的代理解析并连接 IPv4 回环端口。SSH 使用原别名的已知主机密钥校验身份。

`remote-browser` 在 VPS 启动 Chrome，通过 SSH 转发授权画面、输入和标签状态。画布内 `Ctrl+V` 把本机文本送到远端。远端网页复制的短文本可由客户端主动读取，登录终止后关闭远端浏览器。

`client-proxy` 使用常规 Chrome 或 Edge 和独立临时配置。浏览器可复用指向同一 VPS 的本机代理，也可以使用独立的 SSH 动态转发连接。`validateLocalProxyUrl` 校验带明确端口的 HTTP 或 SOCKS5 回环代理地址。

```sh
ssh -N -o ExitOnForwardFailure=yes -o Compression=no -o ControlPath=none \
  -D 127.0.0.1:18080 user@your-vps
```

浏览器的公网 IPv4 与目标 VPS 直连公网 IPv4 一致后，客户端才启动 `client-proxy` 登录。Codex 原生回环回调会自动提交给 VAG。遇到 Antigravity 或 Claude Code 的托管回调时，用户在本机终端粘贴授权码或回调地址，终端静默读取后提交。CLI 在 VPS 换票并保存槽位状态，客户端关闭窗口并删除临时目录。

启用本机工具时，插件在 `127.0.0.1:18101` 提供 MCP Streamable HTTP，签发本轮专用令牌，并将 VPS 侧地址 `http://127.0.0.1:19000/mcp` 传给运行请求。插件负责本机工作区权限及工具审批。仅登录时可省略 `-R`。

## API 概览

| 操作 | 端点 |
| --- | --- |
| 查看节点、CLI、浏览器和原生桌面状态 | `GET /v1/info` |
| 列出槽位与缓存、查询登录态 | `GET /v1/profiles`、`GET /v1/profiles/{id}/auth` |
| 创建槽位、登录、登出、删除 | `POST /v1/profiles/{id}`、`POST /v1/profiles/{id}/login`、`POST /v1/profiles/{id}/logout`、`DELETE /v1/profiles/{id}` |
| 运行、查询和中止 | `POST /v1/runs`、`GET /v1/runs`、`POST /v1/runs/{runId}/cancel` |

`logout` 保留槽位和会话文件，默认清除 CLI 凭据与浏览器缓存。运行接口为授权失效、配额、模型和续聊错误提供稳定错误码。Codex 在原生 CLI 提供累积文本更新时推送增量。

AGY 的两种登录模式都启动 `agy acp --login`。远端模式优先自动中继匹配本轮标签与 OAuth state 的回调。托管页清除地址参数后，VAG 可从本轮活跃的 AGY 最终回调页读取可见授权码，并交给同一登录 PTY。运行使用 `--conversation` 和 NDJSON stdin。`local-bridge` 在槽位的临时 HOME 中读取 `.gemini/config/mcp_config.json`，用 `--settings` 应用本轮权限。登录状态用 `agy usage --json`。 [AGY 无头模式](https://antigravity.google/docs/cli/headless/) · [MCP 配置](https://antigravity.google/docs/mcp) · [AGY 登录](https://antigravity.google/docs/cli/install/)

完整路由、错误和 TypeScript 用法见 [VAG v1 协议](PROTOCOL-v1.md) · [VAG 架构设计](VPS-Agent-Gateway-Architecture.md)。
