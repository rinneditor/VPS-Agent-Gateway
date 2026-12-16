# VPS Agent Gateway 架构设计 v6

VAG 为 CoWork 等桌面客户端提供 VPS 上的原生 Agent CLI。服务用 TypeScript 和 Node.js 22 构建为单文件 `dist/vag.mjs`，生产 JavaScript 依赖为零。CLI 适配器支持 Claude Code、Codex 和 Antigravity（`agy`）。桌面端负责账号选择、对话界面、工作区映射与本机工具审批。

## SSH 拓扑

```mermaid
flowchart LR
    subgraph Desktop["桌面端"]
        Plugin["客户端插件"]
        Local["临时 Chrome 或 Edge"]
        RdpClient["原生 RDP 客户端"]
        MCP["本机 MCP Streamable HTTP"]
    end
    subgraph VPS["VPS"]
        API["VAG API · 127.0.0.1:8000"]
        Remote["Chrome CDP · 127.0.0.1:9222<br/>Xvfb :10 · 800×680"]
        Rdp["可选 xrdp TLS · 127.0.0.1:3389<br/>Xorg :20+ · XFCE"]
        Runner["原生 CLI 进程组"]
        Store[("槽位凭据与会话")]
        Bridge["MCP 回环端口 · 19000–19999"]
    end
    Upstream["上游账号与模型服务"]
    Plugin <-->|"SSH -L · HTTP / SSE"| API
    API <-->|"画面、输入与回调"| Remote
    API -->|"环回就绪探测"| Rdp
    RdpClient <-->|"SSH -L · RDP TLS"| Rdp
    API --> Runner
    Runner <--> Store
    Runner --> Bridge
    Bridge -->|"SSH -R"| MCP
    Plugin -.->|"同节点出口核验"| Local
    Local -->|"经 VPS 出口代理"| Upstream
    Remote --> Upstream
    Runner --> Upstream
```

API 与 Live View 由回环 SSH 正向转发承载。可选的反向转发把 VPS 的回环端口接到本机 MCP 服务。SSH 可经本机 HTTP CONNECT 或 SOCKS5 的 `ProxyCommand` 连接 VPS。若代理服务与 SSH 同机，可在 VPS 的 `/etc/hosts` 配置 `127.0.0.1 vag-ssh.internal`，通过该名称走 IPv4 回环建立 SSH 连接。客户端继续通过 SSH 别名和已知主机密钥校验 VPS 身份。

## 双模式授权

### 远端浏览器 `remote-browser`

`POST /v1/browser/start` 为指定槽位按需拉起 `Xvfb :10` 和原生 Chrome。CDP 绑定 VPS 回环 `127.0.0.1:9222`。客户端经 `GET /v1/browser/stream` 接收标签变化和 `800 × 680` JPEG 画面，通过受控 API 发送点击、键盘、文本、切签或导航操作。授权盒全局单实例，每次允许一个画面订阅者。闲置超时默认为 300 秒，允许配置到 600 秒。

登录流启动该槽位的原生 CLI。AGY 使用 `agy acp --login`。回调优先按当前标签、目标 URL 和 OAuth state 验证。若地址参数被托管页清除，可在本轮活跃的 AGY 最终回调页读取可见授权码，向登录 PTY 递交一次。登录终止后关闭授权盒，成功时默认清空浏览器缓存。`clearBrowserCacheOnComplete: false` 可保留缓存。

启动 Xvfb 前检查物理与 abstract X10 套接字及 CDP 端口。只有锁内 PID 已死、归属与文件类型可确认、套接字与端口空闲时，才会回收当前用户拥有的残留锁和套接字。无法证明安全时返回 `409 BROWSER_PORT_BUSY`。

### 本机隔离浏览器 `client-proxy`

客户端使用独立临时配置启动常规 Chrome 或 Edge。网页可走指向同一 VPS 的本机回环代理，或独立 SSH `-D`。客户端先核对浏览器公网 IPv4 与目标 VPS 的直连 IPv4，再把 `auth_url` 导航到窗口中。CLI 的回环回调由客户端在本机监听，也可从托管页提交授权码。`/v1/profiles/{id}/login/callback` 核对本轮回调类型、地址与 state，CLI 在 VPS 完成换票并保留槽位登录态。

## 原生 RDP 桌面

`vag desktop setup` 或 `install.sh --with-desktop` 配置按需启用的 xrdp 和 XFCE。RDP 以运行 VAG 的普通用户通过 PAM 登录，共用该用户的主目录、`~/.vag` 和已安装工具。xrdp-sesman 从 `:20` 起分配显示号，保留断开的 XFCE 会话。授权盒继续使用 `:10`，同机可运行两种图形会话。

网关以普通用户身份读取 xrdp 的 INI、系统服务状态和端口监听。配置与监听校验通过后，在 `127.0.0.1:3389` 进行 X.224 协商和 TLS 握手。探测使用 1500 毫秒期限，完成后立即释放连接。客户端从 `/v1/info` 取得证书摘要，再核验转发端口上的 TLS 证书。

| VPS 端口或显示号 | 用途 |
| --- | --- |
| `127.0.0.1:8000` | VAG HTTP 和 SSE API |
| `127.0.0.1:9222` | 授权盒 Chrome CDP |
| `:10` | 授权盒 Xvfb |
| `:20+` | xorgxrdp 分配的 XFCE 会话 |
| `127.0.0.1:3389` | 经 SSH 转发的原生 RDP TLS |
| `127.0.0.1:19000–19999` | 每轮 MCP 反向转发 |

## 槽位与运行

```text
~/.vag/
├── env
├── workspaces/
└── profiles/<id>/
    ├── meta.json
    ├── home/
    ├── chrome/
    ├── tmp/
    └── empty-cwd/
```

槽位使用独立的凭据 HOME、Chrome 配置、临时目录和默认工作目录。Linux 上私有目录权限为 `0700`，网关写入的临时配置、元数据和令牌文件权限为 `0600`。服务启动时回收有效槽位 `tmp/` 下遗留的 `run-*` 与 `browser-*` 子目录，使用路径边界和非符号链接检查。

| 操作 | API |
| --- | --- |
| 发现 CLI、协议、槽位 ID 和桌面就绪状态 | `GET /v1/info` |
| 查询完整槽位记录、占用、运行和缓存 | `GET /v1/profiles` |
| 创建槽位与查询授权 | `POST /v1/profiles/{id}`、`GET /v1/profiles/{id}/auth` |
| 清凭据并保留槽位 | `POST /v1/profiles/{id}/logout` |
| 停止进程后删除槽位 | `DELETE /v1/profiles/{id}` |
| 运行、查看活跃任务、取消 | `POST /v1/runs`、`GET /v1/runs`、`POST /v1/runs/{runId}/cancel` |

`logout` 在槽位空闲时关闭同槽授权盒并清理对应 CLI 的凭据。`clearBrowserCache` 默认为 `true`，槽位记录、工作目录与会话文件保留。客户端也可用 `POST /v1/browser/stop` 的 `{ profileId, clearCache: true }` 单独清空浏览器缓存。

- `local-bridge` 使用 `empty-cwd/` 和适配器预设的工具及沙箱限制。按需注入本轮专用的 MCP 配置，允许桌面端审批反向桥上的工具。运行结束清理临时配置和附件。
- `vps-workspace` 根据 `workspaces/` 内的安全相对路径选择远端工作区。`permissionMode` 支持 `plan`、`default` 和 `auto`，由适配器映射为各 CLI 的原生权限参数。省略时沿用原有权限行为。
- `sessionId` 由原生 CLI 提供。客户端带同一槽位的会话 ID 续聊。Codex 对累积文本与推理快照推送增量，完成事件补齐尾部。活跃运行列表提供终止前的运行 ID、槽位、CLI、开始时间和工作区模式。

## 三层防护

1. **传输与鉴权**。API 监听回环地址，使用 Bearer 令牌和恒定时间比较，连续错误触发退避。反向 MCP 仅允许 `http://127.0.0.1:<19000–19999>/`。OAuth 回调按本轮地址和状态校验。网关令牌可用 `vag token rotate` 轮换，重启服务后生效。
2. **数据与访问边界**。CLI 获取白名单子进程环境和独立 HOME。HTTP 头中的客户端标识留在网关。路径策略可清洗或拒绝提示词中的本机绝对路径，图片解码时清理元数据。槽位和远端工作区检查路径、符号链接及目录归属边界。原生 CLI 具有 VAG 系统账户可用的权限，工作区限制由各 CLI 的原生沙箱和权限配置执行。
3. **运行限制与退出清理**。默认同槽位单运行、全局四并发、同槽运行启动间隔 500 毫秒。请求体默认上限为 16 MiB，单张图片默认上限为 5 MiB。主动取消、超时和 SSE 断开会终止对应 CLI 进程组，先发 `SIGTERM`，三秒后强制中止仍存活的进程。运行错误根据内存中的有界诊断尾部归类，对客户端返回稳定错误码和固定文案。

## 模块与部署

| 模块 | 职责 |
| --- | --- |
| `src/sdk/`（`protocol.ts`、`client.ts`） | 对外导出的 HTTP/SSE 契约与 TypeScript 客户端 |
| `src/server/`（`server.ts`、`requests.ts`） | HTTP/SSE 路由与入站参数校验 |
| `src/security/`（`guard.ts`、`images.ts`、`oauth.ts`、`profiles.ts`） | 三层防护、图片元数据清理、OAuth 回调校验与槽位物理隔离 |
| `src/browser/`（`manager.ts`、`native.ts`、`cdp.ts`、`screencast.ts`、`input.ts`） | Xvfb/Chrome 启停、CDP 会话、画面推送与受控输入 |
| `src/desktop/` | RDP 监听检查、TLS 指纹和显式桌面安装 |
| `src/runners/`（`claude-code.ts`、`codex.ts`、`antigravity.ts` 等） | 原生 CLI 适配、流式解析与独立进程组管控 |
| `src/cli/`（`main.ts`、`doctor.ts`、`token.ts`） | 网关、巡检、桌面设置与令牌轮换命令 |

Ubuntu 原生安装使用普通系统账户及用户级 `vag.service`。安装器准备 Node.js 22、Chrome、Xvfb 和授权页面字体，按需补齐 Swap。使用对应账户运行 `vag doctor` 检查依赖、SSH 转发与回环监听。桌面端可根据 [VAG v1 协议](PROTOCOL-v1.md) 复用服务端类型、客户端库和登录流程。
