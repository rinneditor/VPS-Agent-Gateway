# VAG 服务端与插件接入

VAG 为 CoWork 等桌面 Agent 插件提供回环 HTTP/SSE 接口。服务管理配对、凭据隔离、远端进程和转发，文件与命令由官方 CLI 执行。服务使用 TypeScript 和 Node.js 22，生产 JavaScript 依赖为零。桌面插件可直接接入 Linux 服务，无需 VAG Desktop。配对后的 Codex、Claude Code 账号与 API 角色见[客户端配对](#ssh-客户端配对)。

```text
桌面插件 ── SSH -L ──► VAG API :8000 ──► 每个 profile 的原生 CLI
隔离浏览器 ─ 本机代理或独立 SSH -D ─► 同一 VPS ─► OAuth 站点
桌面 MCP ◄── SSH -R ◄── 每轮 CLI 读取 VPS 的 127.0.0.1:19000–19999
```

每个槽位有独立的凭据 HOME、Chrome 数据目录、临时目录和默认工作目录。远端授权盒登录成功后默认清除 Chrome 缓存，CLI 登录凭据继续保存在槽位 HOME 中。临时配置和附件随操作清理，服务重启时回收残留的运行目录。旧服务令牌路径以运行 VAG 的系统账户权限执行，选择 `vps-workspace` 时使用 `~/.vag/workspaces/` 下的目录。标准配对的 Codex 运行另有隔离与工程限制。

## 本地构建与验证

多 CLI API 角色中，Codex 继续使用 `/v1/codex-api/*`，Claude Code 使用 `/v1/api-roles/claude-code/*`。两类角色分别使用 `VAG_CLIENT_CODEX_API_URLS` 和 `VAG_CLIENT_CLAUDE_API_URLS`，API Key 只保存在对应槽位 HOME。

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

Desktop 的两种登录模式都可用回环代理加速 SSH。将本机 HTTP CONNECT 或 SOCKS5 代理配置为 `ProxyCommand`，由代理服务器连接 VPS 的 SSH 端口。回环代理前端可以是 Clash 提供的 Hysteria2 或 AnyTLS 443 节点。代理服务与 SSH 同在一台 VPS 时，在该 VPS 的 `/etc/hosts` 添加 `127.0.0.1 vag-ssh.internal`，把 SSH 连接目标设为 `vag-ssh.internal`，由 VPS 上的代理解析并连接 IPv4 回环端口。SSH 使用原别名的已知主机密钥校验身份。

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
| 管理 Codex 自定义接口槽位 | `POST /v1/codex-api/{models,test,create,update}` |
| 创建槽位、登录、登出、删除 | `POST /v1/profiles/{id}`、`POST /v1/profiles/{id}/login`、`POST /v1/profiles/{id}/logout`、`DELETE /v1/profiles/{id}` |
| 运行、查询和中止 | `POST /v1/runs`、`GET /v1/runs`、`POST /v1/runs/{runId}/cancel` |

`logout` 保留槽位和会话文件，默认清除 CLI 凭据与浏览器缓存。运行接口为授权失效、配额、模型和续聊错误提供稳定错误码。Codex 在原生 CLI 提供累积文本更新时推送增量。

AGY 的两种登录模式都启动 `agy acp --login`。远端模式优先自动中继匹配本轮标签与 OAuth state 的回调。托管页清除地址参数后，VAG 可从本轮活跃的 AGY 最终回调页读取可见授权码，并交给同一登录 PTY。运行使用 `--conversation` 和 NDJSON stdin。`local-bridge` 在槽位的临时 HOME 中读取 `.gemini/config/mcp_config.json`，用 `--settings` 应用本轮权限。登录状态用 `agy usage --json`。 [AGY 无头模式](https://antigravity.google/docs/cli/headless/) · [MCP 配置](https://antigravity.google/docs/mcp) · [AGY 登录](https://antigravity.google/docs/cli/install/)

完整路由、错误和 TypeScript 用法见 [VAG v1 协议](PROTOCOL-v1.md) · [VAG 架构设计](VPS-Agent-Gateway-Architecture.md)。

## SSH 客户端配对

Linux 用户级服务默认提供配对。升级时保留原来的数据目录、env 和槽位，重启用户服务即可。旧客户端仍可使用服务令牌。首次配对需要用户核对 SSH 主机指纹、登录账号和申请范围。可配对的 SSH 账号本身拥有服务所有者权限，请只向可信设备开放该账号。仅转发 HTTP 端口不能签发凭据。

客户端应按 [配对协议](PROTOCOL-v1.md#ssh-客户端配对) 调用 SDK。配对命令只供程序使用，直接在终端运行会把一次性响应写到终端。不要把响应重定向到日志、聊天或普通配置文件。默认只签发 `node:read`。下例列出可选的服务端策略。在服务用户的 `~/.vag/env` 中只保留需要的项，替换示例名称、路径和地址，修改后重启用户服务。仅读取摘要时只需填写资源名单。

```ini
VAG_CLIENT_PROFILES=work,personal
VAG_CLIENT_WORKSPACES=demo
VAG_CLIENT_CODEX_BIN=/opt/codex/bin/codex
VAG_CLIENT_ACCOUNT_ROLES=on
VAG_CLIENT_CODEX_API_URLS=https://api.openai.com/v1,http://127.0.0.1:57978/v1
VAG_CLIENT_CODEX_NATIVE=on
```

默认两份名单均为空。名单按名称精确匹配，对该实例的所有配对客户端生效。设置 `VAG_CLIENT_PAIRING=off` 并重启会暂停新配对和已有客户端鉴权，保留所有者的本机管理命令。重新打开前如需永久失效，请先撤销。操作不登出模型账号，也不轮换服务令牌。

签发范围取节点策略与客户端申请的交集。启用新能力不会给已有授权追加权限。收紧策略后，含已禁用范围的旧授权无法继续鉴权。客户端先检查 `GET /v1/info` 的实际能力，再按需操作。

| 能力 | 除 `node:read` 外所需范围 | 启用条件和行为 |
| --- | --- | --- |
| `codex-account-roles-v1` | `runs:use` | 开启账号角色，配置槽位名单和可用执行方向。使用已授权账号，凭据保存在远端 |
| `client-browser-login-v1` | `profiles:manage` | 开启账号角色并通过登录环境探测。仅在名单内创建 Codex 槽位或重登，返回官方链接，不授予授权盒、剪贴板、账号登出或删除权限 |
| `codex-api-roles-v1` | `runs:use`、`profiles:api` | 配置接口根地址及可用执行方向。只管理当前授权创建的接口角色，重新配对不会转移槽位 |
| `native-channels-v1` | `native:use` | 显式开启并通过原生握手。远端角色还需要相应的账号或接口权限，远端执行器只需获准工程 |

`VAG_CLIENT_CODEX_BIN` 必须指向管理员选定的 Linux 原生 ELF，可用指向该文件的软链接。文件须归服务用户或 root 所有且不可由组或其他用户写入。不要填写 Clash 脚本、npm 的 `codex.js` 或指向脚本的 `codex-real`。普通 CLI 探测继续识别已支持的包装入口。隔离运行还需要可用的 Linux 用户命名空间、`/usr/bin/bwrap` 和 `/usr/bin/node`。CLI 文件或链接目标更换后应重启服务重新探测。探测失败不回退到普通运行器。

已有账号无需登录管理权限。首登或重登另需 `/usr/bin/script`、系统证书与解析配置，且远端可访问登录服务。配对客户端用 `client-browser` 获取本轮链接并在本机准备回环监听，普通打开、无痕打开和复制共用该链接。回调通过原授权交回 VAG，CLI 在独立临时目录完成登录并验证成功后才替换目标槽位凭据。访问凭据过期需重新登录。此模式不使用 Desktop、远端授权盒或代理出口一致性检查。Desktop 的 `client-proxy` 仍需原有出口校验。

接口根地址以逗号分隔，只接受 HTTPS 或明确的本机 HTTP 回环地址。留空的 Codex API 地址按 `https://api.openai.com/v1` 处理，仍须明确列入允许名单。Cockpit 等兼容服务只填前缀，地址从角色所在节点解析。换址须重填 Key。服务不回传密钥。同节点运行只允许名单内的 `vps-workspace` 和 `plan` 或 `auto`。仅使用远端角色操作客户端工程时可以省略远端工程名单，须通过原生角色方向探测。

```sh
node ~/.vag/bin/vag.mjs client list
node ~/.vag/bin/vag.mjs client revoke GRANT_ID
node ~/.vag/bin/vag.mjs client revoke-all
```

单项撤销命令中的占位符应替换为列表返回的授权 ID。换设备时先验证新授权并加密保存，再撤销旧授权。轮换服务令牌只影响使用服务令牌的客户端。回滚软件前停止新配对，撤销在途授权、等待运行清理并归档授权记录。旧软件不会处理客户端凭据。

### 存储和恢复

服务数据目录及其 `clients/` 子目录必须属于服务用户，权限为 0700。管理套接字 `clients/control.sock` 和 `clients/grants.json` 权限为 0600。授权库仅保存密钥摘要和元数据。发现链接、已有套接字或权限异常时停止开放配对，原服务令牌路径继续工作。异常退出留下套接字时，先停服务并确认没有其他实例使用该路径，再由所有者处理遗留套接字。

`~/.vag-client-state/` 按数据目录路径保存独立校验记录，必须与数据备份分开管理。只还原旧授权库会导致校验失败。校验失败、迁移到新主机或无法确认恢复代次时，先关闭服务，分别归档原 `clients/` 和对应校验记录，再以空库启动，重新核对节点并配对。若整机快照同时回滚两份文件，离线校验无法识别同代旧快照，必须在恢复网络访问前执行上述失效流程。

## 原生 CLI 通道的启用条件

标准 Linux 服务默认关闭原生通道。设置 `VAG_CLIENT_CODEX_NATIVE=on` 后，服务在临时空工程使用官方 `app-server` 和 `exec-server` 实测隔离、内层用户映射、环境握手、权限档和进程回收，不发送模型消息。只有通过的方向和权限档可用。当前支持双方同为 Codex 0.177.4 或双方同为 0.178.0。旧服务令牌、`local-bridge` 和同节点运行保持可用。

远端角色使用独立会话进程和私有模型转发，本机执行器由客户端启动并核对工程。远端执行器只挂载名单中的目标工程到 `/workspace`，不接收模型凭据。两个方向都由客户端经 SSH 正向隧道主动接入。客户端负责另一端的隔离、审批和回收。嵌入宿主仍可通过 `startGateway` 注入独立的 `NativeHost`。Claude 的嵌入适配器仍需独立的工具来源与隔离证明，标准服务只提供 Codex。

根包构建后可单独运行 `node tests/native-codex-smoke.mjs` 和 `node tests/native-claude-smoke.mjs`。它们使用临时 HOME 验证官方握手，不发送模型请求。操作顺序见[原生通道协议](PROTOCOL-v1.md#原生-cli-分离通道)。

完整的 Codex 本机验证应在隔离的 Linux 测试环境运行。使用独立临时目录、允许回环的断网环境和两端相同版本的官方二进制。测试用合成凭据、真实 CLI 进程、临时工程和回环模拟 Responses。可选的 `VAG_TEST_OFFLINE_LOGIN=1` 只在断网环境启用，用于验证获取授权链接后取消，不打开浏览器。

```sh
export VAG_TEST_CODEX_BIN=/opt/codex/bin/codex
node tests/linux-pairing.mjs
node tests/linux-api-roles.mjs
node tests/linux-native-roles.mjs
```

## 实施与验收记录

以下为本地工作区的验证状态。VAG 18 和 19 的审查修复已完成本机回归。已部署节点请按 [v1 协议](PROTOCOL-v1.md) 查询能力，版本号本身不能证明某项已启用。

1. [VAG 18 审查修复 · 配对提交失败与授权回收](reviews/18_SSH_CLIENT_PAIRING_FIXES.md)覆盖本地提交回滚、结果不明和撤销回执丢失。
2. [VAG 19 审查修复 · 执行前核验、工具权限与租约回收](reviews/19_NATIVE_CLI_CHANNEL_FIXES.md)覆盖通道放行顺序、Claude 工具范围、清理迟到、工程互斥与 Codex 权限验证。
3. VAG 20 已覆盖同节点 Codex 接口角色，VAG 21 保留普通 CLI 的包装入口识别。两篇均已做本机回归。
4. VAG 22 补齐标准 Linux 服务的 Codex 账号、客户端浏览器登录和双向原生通道。两版官方 CLI 均在 WSL 使用合成凭据与回环模拟模型通过双向命令验证。真实 OAuth、跨系统 SSH 和 CW 接入待单独验收。
