# VAG v1 协议

协议版本为 `1.0`。默认 API 地址为 `http://127.0.0.1:8000`，桌面端通过 SSH 正向转发访问。所有端点要求 `Authorization: Bearer <token>`，可使用服务令牌或满足对应范围的客户端令牌。JSON 请求使用 `Content-Type: application/json`。字段名采用 camelCase，时间戳为 Unix 毫秒。

## 端点

| 方法与路径 | 请求 | 成功响应 |
| --- | --- | --- |
| `GET /v1/info` | 空 | `NodeInfoResponse`，包含协议和网关版本、时区、CLI 能力、`profiles: string[]`、浏览器状态、原生桌面状态与防护参数 |
| `GET /v1/profiles` | 空 | `{ profiles: ProfileSummary[] }`，含槽位元数据、占用状态、活跃运行 ID 和缓存状态 |
| `GET /v1/api-roles` | 空 | `{ slots: ApiSlot[] }`，只返回当前授权拥有的脱敏 API 槽位 |
| `POST /v1/profiles/{id}` | `{ cli }`，CLI 为 `claude-code`、`codex` 或 `antigravity` | `201`，`ProfileRecord` 含 `id`、`cli`、`createdAt`。同 ID 和 CLI 重试会返回原记录 |
| `GET /v1/profiles/{id}/auth` | 空 | `ProfileAuthStatus`，状态为 `authenticated`、`unauthenticated`、`expired` 或 `unknown`，可含脱敏 `accountHint`、`updatedAt`、`detail` |
| `POST /v1/codex-api/models` | `{ baseUrl?, apiKey }`，或带已保存槽位的 `profile, instanceId, revision` | `{ models: string[] }`。配对客户端只访问获准根地址，拒绝重定向和 URL 内凭据 |
| `POST /v1/codex-api/test` | `{ baseUrl?, apiKey, model }`，或带槽位绑定 | `{ models: [] }`。只在用户明确点击时发送一条短 Responses 请求 |
| `POST /v1/codex-api/create` | `{ profile, baseUrl?, apiKey, model }` | `201`，返回无密钥的 `{ models: [], slot: ApiSlot }`。重名和未获准地址拒绝 |
| `POST /v1/codex-api/update` | `{ profile, instanceId, revision, baseUrl?, model, apiKey? }` | `{ models: [], slot: ApiSlot }`。地址变化必须提供新 Key，成功后生成新 revision |
| `POST /v1/api-roles/{codex|claude-code}/{models,test,create,update}` | 同上，带 `cli` 的通用 API 角色协议 | Claude Code 使用 Anthropic Messages，Codex 使用 Responses。也接受 `/v1/claude-api/*` 兼容别名 |
| `POST /v1/profiles/{id}/logout` | 空或 `{ clearBrowserCache? }` | `{ status: "logged_out", profileId, clearedBrowserCache }`。清除该槽位的 CLI 凭据 |
| `DELETE /v1/profiles/{id}` | 空 | `{ status: "deleted", profileId }`。等待该槽位的活跃进程和授权盒退出后清理目录 |
| `POST /v1/browser/start` | `{ profileId, idleTimeoutSec? }` | `{ status: "running", profileId, width, height, expiresAt }` |
| `POST /v1/browser/stop` | 空或 `{ profileId?, clearCache? }` | `{ status: "stopped" }`，指定槽位时只关闭该槽位的浏览器，支持重复调用 |
| `POST /v1/browser/clipboard` | `{ profileId }` | `{ text }`，用户主动请求时读取当前授权浏览器的短文本剪贴板，最多 512 字符 |
| `GET /v1/browser/stream` | 空 | `BrowserStreamEvent` 流，同一时间允许一个观看者 |
| `POST /v1/browser/input` | `BrowserInputRequest` | `{ ok: true }`，向当前标签派发受控输入 |
| `POST /v1/browser/tab` | `{ profileId, tabId }` | `{ ok: true }`，激活标签并切换画面 |
| `POST /v1/profiles/{id}/login` | 旧模式为 `{ mode?, clearBrowserCacheOnComplete? }` 或空，默认 `remote-browser`。配对直开用 `{ mode: "client-browser", accountBinding }` | `LoginStreamEvent` 流 |
| `POST /v1/profiles/{id}/login/callback` | 直开用 `{ loginId, callbackUrl }`。`client-proxy` 沿用 `{ callbackUrl }` 或托管回调的 `{ code, state? }` | `{ ok: true }` 仅代表回调已递交，登录结果以原流终态为准 |
| `POST /v1/runs` | `RunChatRequest` | `RunStreamEvent` 流 |
| `GET /v1/runs` | 空 | `{ runs: ActiveRunInfo[] }`，列出当前活跃的运行 |
| `POST /v1/runs/{runId}/cancel` | 空 | `{ status: "cancelling", runId }`。进程退出并清理后，运行流发出 `aborted` |
| `GET /v1/workspaces` | 空 | `{ workspaces: string[] }`，列出配置数据目录下 `workspaces/` 的一级目录 |

槽位 ID 以字母或数字开头，后续可含下划线和连字符，长度最多 64，且须避开系统保留名。

四个 Codex 接口操作中，`baseUrl` 省略或为空字符串均使用 `CODEX_DEFAULT_API`（`https://api.openai.com/v1`）。配对请求仍须匹配管理员允许的根地址。自定义接口需在每次操作中显式传入原前缀。若目标改变，旧 Key 不能沿用。仅填写 Key 不触发网页登录。

Claude Code API 角色默认使用 `https://api.anthropic.com`，请求适配为 Anthropic Messages `/v1/messages` 和模型 `/v1/models`。`VAG_CLIENT_CODEX_API_URLS` 与 `VAG_CLIENT_CLAUDE_API_URLS` 分别控制两类角色的地址允许列表。

Desktop 的服务连接可以使用各自的官方默认地址。配置任一允许列表后，两个 Agent 的自定义地址都必须分别获准。全部列表均未配置时，仅管理端旧 Codex 接口保留原有自定义地址兼容行为。配对客户端始终按各自允许列表校验，包括官方地址。地址被移出允许列表后，原槽位仍可读取、换址或空闲删除，不能继续向该地址发起测试、核验或运行。

## 原生 RDP 桌面

`GET /v1/info` 中的 `runners[]` 在 `available=false` 时可附带 `unavailableReason`。`not-found` 表示启动时未找到入口或解释器，`probe-failed` 表示版本探测失败或超时。旧网关省略此字段时，客户端仅显示暂不可用。

`GET /v1/info` 返回 `desktop` 对象。SDK 将 `NodeInfoResponse.desktop` 声明为可选字段，以兼容较早的网关和客户端测试替身。SDK 的 `RDP_PORT` 常量为 `3389`。

| 字段 | 类型与含义 |
| --- | --- |
| `installed` | 布尔值。检测到 xrdp 程序或配置文件 |
| `ready` | 布尔值。等价于 `status === "ready"` |
| `status` | `unconfigured`、`stopped`、`degraded` 或 `ready` |
| `protocol`、`listenHost`、`port` | 固定为 `"rdp"`、`"127.0.0.1"`、`3389`，描述预期的 SSH 隧道终点 |
| `username` | 可选，运行网关的普通 Linux 用户名，可用于预填 RDP 用户名 |
| `certificateFingerprint` | 就绪时提供，服务器证书 DER 内容的 SHA-256 摘要，64 个小写十六进制字符 |
| `detail` | 可选，未就绪时的诊断摘要 |

| 状态 | 含义 |
| --- | --- |
| `unconfigured` | xrdp 程序或配置缺失 |
| `stopped` | 配置通过检查，服务未运行或回环端口尚未监听 |
| `degraded` | 监听地址、TLS、会话配置、桌面组件或连接检查异常 |
| `ready` | xrdp 和 xrdp-sesman 活跃，仅在 IPv4 回环监听，XFCE 及 xorgxrdp 可用，且 X.224 协商已成功升级到 TLS |

1. 经校验过 SSH 主机密钥的 API 隧道读取 `desktop`。收到 `ready` 和有效指纹后，用同一 SSH 主机建立 `-L 127.0.0.1:<localPort>:127.0.0.1:3389`。
2. 客户端在本机转发端口发出 RDP X.224 请求并选择 `PROTOCOL_SSL`。在同一连接完成 TLS 后，计算服务器证书 DER 的 SHA-256 并与 `certificateFingerprint` 精确比较。指纹缺失或不匹配时中止连接。证书更换后，从已经验证的 API 隧道重新读取状态。
3. 指纹核验通过后，在原生 RDP 客户端连接 `127.0.0.1:<localPort>` 并选择 Xorg。PAM 密码由用户在客户端输入。

## 槽位生命周期

`GET /v1/profiles` 每项含 `id`、`cli`、`createdAt`、`busy`、`activeRunIds`、`hasBrowserCache`。`busy` 表示有在途槽位操作。`activeRunIds` 只包含 API 当前跟踪的运行。`hasBrowserCache` 表示账号槽位的有效浏览器缓存目录非空。

`authType` 是可选的 `account` 或 `api`。旧网关未提供时，出现 `api` 或 `apiModel` 即按 API 槽位处理。旧客户端仍可读取 `apiModel` 和原有账号字段。API 槽位不返回账号绑定，不能启动授权浏览器、执行网页登录或清理浏览器缓存。管理端保留旧版接口路径。账号绑定仅对具备相应权限的配对客户端返回。

VAG Desktop 在同一登录窗口中选择位置，默认使用 `remote-browser`，也可显式选择 `client-proxy`。CW 单独使用 `client-browser`、`accountBinding` 和 `loginId` 回调，无需安装 Desktop。两端均不得自动改用其他登录位置。

`logout` 在槽位空闲时关闭该槽位的授权盒并清除原生凭据。默认清空浏览器缓存，传 `{ clearBrowserCache: false }` 保留缓存。`clearedBrowserCache` 表示本次是否执行缓存清理。活跃运行或登录期间返回 `409 PROFILE_BUSY`。槽位、工作目录和会话文件保留，重新授权可沿用原槽位 ID。

`GET /v1/runs` 每项含 `runId`、`profileId`、`cli`、`startedAt`、`workspaceMode`。客户端重连后可查询仍活跃的运行并按 `runId` 取消。原运行流断开时服务端中止对应任务。

## 授权盒

授权盒全局单实例，视口为 `800 × 680`。同槽位在有效期内重复调用 `start` 会复用同一个浏览器。`idleTimeoutSec` 默认为 300 秒，范围为 1–600 秒。成功输入、切签和重复启动会刷新过期时间，最新值见 `/v1/info` 的 `browser`。

`clearCache` 默认为 `false`。指定 `profileId` 并传 `clearCache: true` 时，服务端确认槽位空闲后关闭浏览器并清空缓存。活跃运行或登录期间的清理请求返回 `409 PROFILE_BUSY`。空请求及只含 `profileId` 的请求沿用原有的关闭行为。

| 观看事件 | 数据字段 |
| --- | --- |
| `tabs` | `tabs` 中每项含 `id`、`title`、`origin`、`active`。`origin` 只包含协议、主机和端口 |
| `frame` | `tabId`、`seq`、`width`、`height`、`format: "jpeg"`、`dataBase64`。`seq` 在观看流内递增 |
| `closed` | `reason`，如 `browser_stopped`、`idle_timeout`、`browser_exited` 或 `browser_stream_failed` |

连接时发送当前画面，之后只在画面变化时推送帧。第二个观看流收到 `409 BROWSER_VIEWER_BUSY`。客户端断开后停止推帧，可以在授权盒到期前重新连接。点击、键盘和文本都会发送到当前激活的标签。

| `type` | 除必填 `profileId` 外的字段 |
| --- | --- |
| `click` | `x`、`y`，可选 `button` 为 `left` 或 `right`，可选 `clickCount` 为 `1` 或 `2` |
| `wheel` | `x`、`y`、`deltaX`、`deltaY` |
| `key` | `key` 为 `Enter`、`Backspace`、`Tab`、`Escape`、`ArrowUp`、`ArrowDown`、`ArrowLeft`、`ArrowRight` 或 `SelectAll` |
| `text` | `text` 最多 512 个 Unicode 字符且禁止 NUL。可选 `submit: true` 会在写入后按一次 `Enter` |
| `refresh`、`back` | 空 |

坐标必须是 `[0, width]`、`[0, height]` 范围内的有限数值，滚轮增量也须有限。本机输入栏可用系统自带的 `Ctrl+V`，用户提交后才将这段文字原样发送给远端焦点。请求和诊断日志省略该文本。

## SSH 转发与登录模式

客户端通过 SSH `-L 127.0.0.1:18000:127.0.0.1:8000` 访问 API，工具桥可在同一连接增加回环 `-R`。SSH 的 `ProxyCommand` 可通过本机 HTTP CONNECT 或 SOCKS5 代理接入 Hysteria2 或 AnyTLS 443 链路。代理服务与 SSH 同机时，在 VPS 的 `/etc/hosts` 配置 `127.0.0.1 vag-ssh.internal`，将代理连接目标设为该名称，让 VPS 上的代理走 IPv4 回环访问 SSH。SSH 使用原别名的已知主机密钥校验身份。

### 配对客户端在本机浏览器打开

仅当配对响应含 `client-browser-login-v1` 时可使用此模式。对名单内的 Codex 槽位，先从 `GET /v1/profiles` 取得当前 `accountBinding`。需要新槽位时先向获准的名称提交 `{cli:"codex"}` 并刷新列表。登录请求必须恰好包含 `mode:"client-browser"` 和绑定，服务令牌不使用该模式。账号已可用时无需重新登录。

远端 CLI 在临时 HOME 内生成链接。VAG 只接受 `https://auth.openai.com/oauth/authorize`、唯一非空 state 与受限的回环 `/auth/callback` 跳转。客户端收到 `auth_url` 后校验链接、槽位和本轮 `loginId`，先在本机绑定对应回环端口和路径，再使用同一链接普通打开、无痕打开或复制。端口冲突时取消本轮，不替换授权链接的跳转地址。此模式无需授权盒、远端浏览器驱动或代理出口比对。

将完整回调 URL 和 `loginId` 交给原节点、原授权、原槽位。地址必须与链接中的 `redirect_uri` 一致，只有一个有效 code 和匹配的 state。请求开始递交后不能再用。回调与授权链接不得记录、持久化或写入工程。断线、撤销或十分钟超时会取消登录。CLI 成功且本轮回调已递交，确认槽位实例及原凭据未变后才替换 `auth.json`。成功后重新读取绑定。访问凭据过期需重新登录。

### Desktop 原有两种模式

`remote-browser` 在 VPS 启动 Chrome，通过 API 传输画面和输入。开启授权盒后调用 `/login`，登录终止时服务端关闭该槽位的授权浏览器。`client-proxy` 在本机启动带独立临时配置的常规 Chrome 或 Edge，由用户操作浏览器。网页出口可复用同一 VPS 的回环代理，也可另起 SSH 连接启用 `-D 127.0.0.1:18080`。两个 SSH 连接可用 `Compression=no` 与 `ControlPath=none` 关闭压缩和复用。

SSH 连接代理与网页登录代理可独立配置。SSH 端口与主机密钥由别名配置指定，代理连接目标可使用安全主机名或 IPv4，例如 `vag-ssh.internal`。

`validateLocalProxyUrl` 从 `vps-agent-gateway/client` 导出，接受 `http:`、`socks5:`、`socks5h:` 与明确的 `1–65535` 端口。主机限定为 `127.0.0.1` 或 `localhost`，返回值统一使用 `127.0.0.1`。浏览器启动时将 `socks5h:` 写作 `socks5:`。

使用 `client-proxy` 时，客户端必须比较同一个隔离窗口经代理探测到的公网 IPv4 与目标 VPS 直连探测到的公网 IPv4。只有两个有效地址完全相同，才发起登录并打开流返回的 `auth_url`。代理客户端的路由规则需要保证登录站点和探测站点使用同一 VPS。授权 URL 和回调都按敏感数据处理。

| `auth_url.callback` | 客户端行为 |
| --- | --- |
| `{ kind: "loopback", port, path }` | 在本机 `127.0.0.1:<port>` 接收该路径的跳转，提交完整 `callbackUrl` |
| `{ kind: "code", redirectOrigin, redirectPath }` | 从常规浏览器的托管回调页复制回调 URL 或授权码，在本机终端静默输入。匹配目标和 state 后提交 `callbackUrl` 或 `{ code, state? }`。遇到 `CODE#STATE` 时拆开这两个字段 |

回环回调支持在常规浏览器窗口中完成授权。客户端可先从该窗口报告公网 IPv4，通过校验后打开上游授权页，并在本机回环监听器接收回调。用户在浏览器内操作登录页。

服务端保存该次 OAuth 请求的预期回调规格与 `state`。回环回调使用 `localhost` 或 `127.0.0.1`，端口须处于 `1024–65535` 且排除 `8000` 和 `9222`。网关按锁定的端口和路径重构回环地址，发送一次 GET 并停在 CLI 返回的重定向响应。托管回调按锁定的 origin 和路径匹配，授权码长度为 1–512。若 OAuth 请求带 `state`，回调中须精确匹配。网关使用对应 CLI 的原生格式把授权码写入当前登录 PTY。

回调开始递交后，该轮拒绝重复提交。过期或缺少活跃登录时返回 `409 LOGIN_NOT_ACTIVE`，已提交时返回 `409 LOGIN_CALLBACK_USED`。`client-proxy` 服务端等待最多十分钟，CLI 可提前结束。客户端应在登录终止或用户关窗时清理本机浏览器配置。

`remote-browser` 的 AGY 登录优先使用匹配本轮 state 的回调事件。托管页面清除回调参数后，VAG 只在本轮活跃标签的 `https://antigravity.google/oauth-callback` 读取可见授权码，向等待中的登录 PTY 递交一次。登录流仅传递进度和登录结果。

远端登录结束后，网关关闭该槽位的浏览器。授权成功时 `clearBrowserCacheOnComplete` 默认为 `true`，关闭后清空浏览器缓存并保留 CLI 保存的凭据。传 `clearBrowserCacheOnComplete: false` 可保留缓存。失败和中止后可沿用缓存重试。

## 运行请求

| 字段 | 用途 |
| --- | --- |
| `profileId`、`message` | 必填。槽位 ID 与用户消息 |
| `accountBinding`、`apiBinding` | 标准配对运行按凭据来源提供其一，形如 `{instanceId,revision}`。使用账号列表中的最新绑定，或从 `ApiSlot` 提取两项。不得混用 |
| `runId` | 可选。需要在收到首个事件前发起取消时由客户端指定。省略时由网关生成 |
| `sessionId` | 可选或 `null`。传入该槽位前次 `completed` 中的会话标识可继续会话 |
| `systemPrompt`、`model`、`effort` | 可选或 `null`。Claude 使用原生追加系统提示词，Codex 与 AGY 把指令和用户消息一起写入 stdin |
| `images` | 可选。每项为 `{ mediaType, dataBase64 }`。Claude 和 Codex 支持 PNG、JPEG、WebP。`runners[].images` 表示附件能力 |
| `workspaceMode` | 默认 `local-bridge`，也可选择 `vps-workspace` |
| `permissionMode` | 可选 `plan`、`default`、`auto`。仅在 `vps-workspace` 生效，省略时沿用 CLI 原有行为 |
| `vpsWorkspace` | `vps-workspace` 必填。相对于 VAG 数据目录中 `workspaces/` 的目录路径 |
| `mcpBridge` | `local-bridge` 可选。`{ url, token, serverName? }`，默认服务器名 `vag_local` |
| `timeoutSec` | 默认 300 秒，范围为 1–3600 秒 |

桥接地址必须采用 `http://127.0.0.1:<19000–19999>/…`。客户端为每轮签发并回收独立的桥令牌。网关清洗提示词中的本机绝对路径和附件中的元数据。单个请求默认上限为 16 MiB，单张图片解码后上限为 5 MiB。

Codex 进程从本轮子进程环境变量 `VAG_MCP_BRIDGE_TOKEN` 读取桥令牌。AGY 以 `--input-format stream-json --output-format stream-json` 接收 stdin 中的 NDJSON。

| `permissionMode` | Claude Code | Codex | Antigravity |
| --- | --- | --- | --- |
| `plan` | `--permission-mode plan` | `sandbox_mode="read-only"` | `--mode plan` |
| `default` | `--permission-mode default` | `sandbox_mode="workspace-write"` | `--mode accept-edits` |
| `auto` | `--permission-mode acceptEdits` | `sandbox_mode="workspace-write"` | `--mode auto` |

`local-bridge` 使用固定的工具和沙箱策略，桥接工具由本机客户端授权。

## SSE

成功启动流时返回 `200` 和 `Content-Type: text/event-stream; charset=utf-8`。每条事件含一个 `event` 行和一个 JSON `data` 行，以空行结束。服务每 15 秒发送一次 `: ping` 注释。

```text
event: text_delta
data: {"type":"text_delta","delta":"你好"}

```

| 运行事件 | 数据字段 |
| --- | --- |
| `started` | `runId`、`cli`、`sessionId?` |
| `thinking`、`text_delta` | `delta` |
| `tool_call` | `callId`、`name`、`input` |
| `tool_result` | `callId`、`output`、`isError?` |
| `usage` | `inputTokens`、`outputTokens`、`cacheReadTokens?` |
| `completed` | `runId`、`sessionId?`、`exitCode` |
| `aborted` | `runId`、`reason` |
| `error` | `code`、`message` |

登录流先发出 `waiting`。远端授权盒导航后发出 `browser_opened`。`client-proxy` 和 `client-browser` 发出含 `url` 和 `callback` 的 `auth_url`，后者另有必需的 `loginId`。登录流以 `succeeded`、`failed` 或 `aborted` 结束。登录事件含 `profileId`，成功事件附 `auth`，失败事件附错误码和消息，取消事件附 `reason`。仅远端授权盒模式在登录结束后关闭授权盒。

`completed`、`aborted` 和 `error` 结束运行流。客户端断开运行或登录 SSE 时，网关中止对应的 CLI 操作。在 POSIX 上，CLI 以独立进程组运行，取消时先发 `SIGTERM`，宽限 3 秒后对仍存活的进程组发 `SIGKILL`。

Codex 将带 `item.id` 的 `item.updated` 文本和推理快照按增长前缀推送。`item.completed` 补齐尚未发送的尾部，也兼容只提供完成事件的版本。

| CLI 运行错误码 | 含义 |
| --- | --- |
| `CLI_AUTH_EXPIRED` | 槽位需要登录，或凭据已经失效 |
| `CLI_QUOTA_EXCEEDED` | 上游配额用尽或触发速率限制 |
| `CLI_MODEL_UNAVAILABLE` | 请求的模型不可用 |
| `CLI_SESSION_NOT_FOUND` | 指定会话找不到或无法继续 |
| `CLI_RUN_FAILED` | CLI 运行失败 |
| `CLI_UNAVAILABLE` | 缺少可用的 CLI，或当前隔离环境无法核实账号。状态未知时不能推断凭据已过期 |

运行失败消息使用固定文案。分类所用的 stderr 和失败事件摘要最多保留 8 KiB，随本轮运行释放。

## HTTP 错误

SSE 响应头发出前，错误使用 `{"error":{"code":"…","message":"…"}}`。

| 状态 | 常见原因 |
| --- | --- |
| `400` | 无效 JSON、ID、模式或附件 |
| `401` | Bearer 令牌缺失或无效 |
| `403` | 桥接地址越界、路径越界或命中路径拒绝策略 |
| `404` | 槽位、工作区、运行或端点不存在 |
| `409` | 槽位正忙、运行 ID 重复或者授权盒未就绪或被占用 |
| `413` | 请求体或解码后的单张图片超限 |
| `415` | 请求媒体类型不受支持 |
| `429` | 鉴权退避、运行间隔过短或全局运行并发已满。响应含 `Retry-After` 秒数 |
| `502`、`503` | 本机 CLI、授权盒或其他基础能力失败或暂时不可用 |

默认每个槽位只允许一个运行，登录期间独占该槽位。全局默认四个并发运行，同槽位启动间隔默认 500 ms。鉴权默认在 60 秒窗口内累计五次连续失败时开始退避。

## 接入示例

```sh
VAG_URL=http://127.0.0.1:18000
curl -fsS "$VAG_URL/v1/info" -H "Authorization: Bearer $VAG_TOKEN"
curl -fsS "$VAG_URL/v1/profiles/demo" -H "Authorization: Bearer $VAG_TOKEN" \
  -H "Content-Type: application/json" -d '{"cli":"codex"}'
curl -fsSN "$VAG_URL/v1/runs" -H "Authorization: Bearer $VAG_TOKEN" \
  -H "Content-Type: application/json" -d '{"profileId":"demo","message":"用一句话解释 SSE"}'
```

```ts
import { VagClient } from "vps-agent-gateway/client";
import type { RunChatRequest } from "vps-agent-gateway/protocol";

const client = new VagClient({ baseUrl: "http://127.0.0.1:18000", token: gatewayToken });
const request: RunChatRequest = { profileId: "demo", runId: "desktop-42", message: "用一句话解释 SSE" };
const abort = new AbortController();
for await (const event of client.run(request, abort.signal)) {
  if (event.type === "text_delta") process.stdout.write(event.delta);
}
```

`VagClient` 的 JSON 方法返回类型化结果，非成功的 HTTP 响应抛出带 `status`、`code` 和可选 `retryAfter` 的 `VagClientError`。`browserStream`、`login` 和 `run` 返回异步可迭代流，支持传入 `AbortSignal`。查看画面时可配合 `browserInput` 和 `selectBrowserTab` 操作当前浏览器。

本机隔离窗用 `client.login(id, { mode: "client-proxy" }, signal)` 和 `client.submitLoginCallback(id, { callbackUrl }, signal)`。已有的 `client.login(id, signal)` 仍使用远端授权盒。

配对直开用 `client.login(id, { mode: "client-browser", accountBinding }, signal)`。收到链接并完成本机回环跳转后使用 `client.submitLoginCallback(id, { loginId, callbackUrl }, signal)`，继续读取原登录流直至终态。

`client.listProfiles(signal)`、`client.logout(id, input, signal)` 和 `client.listRuns(signal)` 管理槽位及活跃运行。关闭授权盒可用 `client.stopBrowser(signal, { profileId, clearCache: true })`。原有的 `client.stopBrowser(signal, profileId)` 继续支持。

## 可选能力与并发控制

网关使用 `protocolVersion: "1.0"`。客户端通过 `GET /v1/info` 的可选 `capabilities: string[]` 判断支持范围。缺少该字段时按旧网关处理。可选 `buildId` 为发布构建的源码打包结果与版本的 SHA-256 前 16 位，供区分同版构建。完整产物校验仍以文件 SHA-256 为准。

| 能力 | 语义 |
| --- | --- |
| `idle-delete` | 新建槽位及列表记录返回 `instanceId`，旧槽位按既有创建时间派生兼容值。调用 `POST /v1/profiles/{id}/delete-if-idle`，账号请求体为 `{ instanceId }`，API 请求体为 `{ instanceId, revision }`。同一槽位互斥区内核验实例和占用，冲突时返回 409，不中止现有作业。成功响应与原 DELETE 一致 |
| `browser-session` | 客户端为本轮远端登录随机生成 32 至 64 个字母、数字、下划线或连字符，通过 `X-Vag-Browser-Session` 在浏览器启动、画面、输入、切签、剪贴板、停止及远端登录时携带。授权盒存在时，标识不同或缺失返回 409。标识只保存在内存，无此标识的旧会话继续按旧协议使用 |
| `strict-auth` | AGY 要求明确登录标志或已识别的用量响应。Codex 状态命令结果不明时，凭据文件存在也返回 `unknown`。结果不明不能视作登录成功 |

SDK 删除账号时调用 `client.deleteIdleProfile(id, instanceId, signal)`，删除 API 时追加第四个参数 `revision`。条件失败时不得自动降级到原有强制删除。调用 `client.withBrowserSession(randomUUID())` 获得本轮专用客户端，用它执行所有相关调用。浏览器会话标识防止控制请求串到另一轮，不能代替网关 Bearer 鉴权或隔离持有同一令牌的管理员。原有 DELETE 仍能强制结束任务和删除槽位。

从 `vps-agent-gateway/rdp` 导入 `probeRdpTlsFingerprint({ port, timeoutMs, signal })`，仅在 Node 主进程运行。函数在本机回环转发端口完成 X.224 与 TLS，返回证书 DER 的 SHA-256 小写十六进制。应用须另行核对 API 和已确认的信任记录。

## SSH 客户端配对

本扩展保持协议版本 `1.0`。首次探测使用已核验 SSH 用户和主机密钥的连接，固定执行 `node ~/.vag/bin/vag.mjs client pair --stdio`，禁用 PTY 和 agent 转发。用户输入只经 stdin 发送。每次写入单个 UTF-8 JSON 对象后关闭 stdin，消息上限 8192 字节。stdout 只允许一条 JSON 响应。不要在 SSH 异常、调试日志或界面中回显原始输出。

1. 发送 `{version:1,requestId,clientId,label,scopes,expectedNodeId?}`。每次申请和每个安装分别用安全随机 UUID 标识请求和客户端，重配携带原节点 ID。标签 1–80 个字符。响应包含 `{version:1,requestId,clientId,nodeId,grantId,token,scopes,activateBy,expiresAt}`。密钥为 32 个随机字节的 base64url 表示，仅签发时返回一次。期限为待激活 120 秒、签发起 90 天。每分钟至多签发 10 次。
2. 先加密暂存，再经同一 SSH 连接的回环正向转发使用新凭据。`POST /v1/clients/self/activate` 只接受 `{requestId,nodeId,grantId}`。成功返回 `{nodeId,grantId,scopes,expiresAt,state:"active"}`。相同绑定可幂等重试。待激活状态只能激活或自助撤销。
3. `GET /v1/info` 必须匹配节点 ID、能力 `client-pairing-v1` 及 `clientGrant: {grantId,scopes,expiresAt}` 后再提交。SDK 的 `pairClient` 由宿主提供 SSH 传输、加密暂存和提交回调。断线时用 `resumePairing` 和同一暂存记录恢复。取消可传入 AbortSignal。如果撤销未获成功响应，保留记录待管理员核对。
4. `DELETE /v1/clients/self` 无请求体，成功返回 `{grantId,state:"revoked"}`。撤销后认证返回 401。普通 401 不能证明已撤销。服务令牌不调用这两个自助接口。

标准 Linux 服务默认只签发 `node:read`。申请范围与节点策略取交集。只读客户端可查看允许的节点、槽位和工程摘要，`runners: []` 仅表示没有披露可用运行器。按 `GET /v1/info` 返回的能力决定入口。

| 能力 | 标准服务的范围与资源 |
| --- | --- |
| `codex-account-roles-v1` | `node:read + runs:use`，名单内已授权的 Codex 账号。允许查状态和运行，不要求登录管理权 |
| `client-browser-login-v1` | `node:read + profiles:manage`，名单内的 Codex 新建、状态、登录和回调。不能操作 Desktop 浏览器、剪贴板、账号登出或删除 |
| `codex-api-roles-v1` | 配对时须有 `node:read + runs:use + profiles:api`。仅对创建该接口槽位的授权返回 `api` 摘要并允许管理。按实例和修订空闲删除时提交 `{instanceId,revision}` |
| `native-channels-v1` | `node:read + native:use`，另按方向核对获准角色或工程。只能使用已协商的适配器 |

账号槽位在有使用权或登录权时返回 `accountBinding`。实例或凭据版本改变后，旧请求返回 `BINDING_CHANGED`，接口角色的旧修订返回 `API_CHANGED`。标准配对的 `POST /v1/runs` 只接受名单内 `vps-workspace`、显式 `plan` 或 `auto`，仅能列出和取消本授权的运行。同节点续聊只接收服务此前签发的会话句柄，复核授权归属、实例、凭据代次与工程目录身份。未知或不匹配的句柄返回 `CLI_SESSION_NOT_FOUND`。不接收本机工具桥。

旧嵌入宿主仍可显式注入独立运行器、浏览器驱动和资源策略，按原授权操作本人的隔离浏览器和获准槽位。此类管理能力不会因开启标准服务的浏览器直开而启用。

SSH 失败非零退出，返回 `{version:1,requestId,error:{code,retryAfterSec?}}`。无法解析请求标识时为空字符串。重复待激活请求返回 PAIR_PENDING，等待过期或由管理员撤销后使用新请求。PAIR_RATE_LIMIT 按提示等待。PAIR_UNSUPPORTED 可由用户选择手动方式。PAIR_DISABLED、PAIR_FORBIDDEN 不自动重试或提权。PAIR_EXPIRED、PAIR_NODE_CHANGED 需重新核验。PAIR_INVALID 和 PAIR_STORAGE 分别表示消息或存储异常。HTTP 401、403、429 分别表示无效凭据、权限不足、限流，429 遵循 Retry-After。网关错误不改变角色登录态。

### 配对提交与恢复

宿主在 stageEncrypted 中保存绑定、连接修订号和 staged 阶段。markRecovery(binding, state)、readRecovery(binding) 和 clearRecovery(binding) 按 nodeId、clientId、requestId、grantId 操作同一条加密记录。宿主须在 commit(info) 事务中检查连接修订号，旧尝试不可覆盖新绑定。SDK 合并同绑定的并发恢复。重启后由宿主读取原凭据并调用 resumePairing，不能重新签发。未提供持久化阶段回调的旧宿主只支持进程内恢复，结果不明须人工核对。

明确收到其他节点 ID 后立即停止，不向该目标补发撤销请求，应先核对 SSH 身份。提交前记录 committing。commit 正常返回即成功。抛错时 inspectCommit(binding) 返回 committed、rolled-back 或 unknown。已提交只核验 info，不重提或撤销。确定回滚只撤销新授权。缺少证据时报告 PAIR_COMMIT_UNKNOWN，保留恢复记录。进入提交后取消也按事务结果处理。重配成功后由宿主独立撤销旧客户端授权。

暂存失败、权限不足、取消及明确回滚使用独立 5 秒撤销期限。记录 revoking 后只可继续补偿。仅匹配 grantId 和 revoked 状态的回执可确认撤销。断线、超时、401 或错误回执均返回 PAIR_REVOKE_UNCONFIRMED。PairRecoveryError 只提供脱敏绑定、expiresAt 和 originalCode。暂存未成功时按 activateBy 核对未激活授权。恢复记录仅在已提交或确认撤销后清理。不要用服务令牌进行自助撤销。

## 原生 CLI 分离通道

此扩展保持协议 1.0。标准 Linux 服务仅在显式配置且隔离、握手、权限和进程回收探测通过后开放 Codex。受信任的嵌入宿主仍可提供独立适配器。只安装 CLI 或升级 SDK 不会启用执行权限。服务令牌沿用原接口。配对客户端须有 `node:read`、`native:use`，远端角色另需 `runs:use` 和相应凭据权限。现有 `runs` 不自动切换到新通道。

### 协商与控制

先检查 `GET /v1/info` 的 `capabilities` 是否包含 `native-channels-v1`。SDK 的 `nativeCapabilities()` 会执行此检查。`GET /v1/native/capabilities` 返回 version、nodeId、每次启动重新生成的 bootId 和 adapters。适配器按 cli、remotePart、transport、cliVersion、permissions、features 分开报告 available 和不可用原因。`negotiateNative()` 只匹配一端 role、一端 executor、相同版本和传输、共同权限、workspace-bound 和 cancel。Codex 版本允许 0.177.4 和 0.178.0，两端必须相同。Claude Code 2.1.351 仅保留嵌入宿主适配。未知版本、缺失能力或握手不匹配时停止。

标准 Codex 角色方向返回 `workspace-root-sha256` 和当前授权可用的 `account-revision`、`api-revision`。执行器方向返回 `workspace-mount-v1`。客户端须按所选凭据来源和工程方向核对这些特性。某一方向可用不代表另一方向可用。

| SDK 方法 | HTTP | 约束 |
| --- | --- | --- |
| prepareNative | POST /v1/native/leases | 按授权和 runId 去重。重复请求返回当前状态，内容冲突为 RUN_ID_CONFLICT |
| nativeStatus | GET /v1/native/leases/{runId} | 只显示本授权的状态与序号，不重播数据 |
| openNativeChannel | GET /v1/native/leases/{runId}/channel | Node 主进程通过 SSH 回环地址发起一次 HTTP Upgrade，协议 vag-native-v1。拒绝浏览器来源 |
| startNative | POST /v1/native/leases/{runId}/start | 只可消费一次，响应为 SSE |
| replyNative | POST /v1/native/leases/{runId}/reply | 仅接受本轮 requestId 和 decision 或 answers。过期、重复或错轮返回 409 INTERACTION_STALE |
| nativeControl | POST /v1/native/leases/{runId}/renew、cancel 或 release | 续期、取消或正常释放执行器，空对象请求体 |

除创建和状态查询外，租约请求同时提交 Bearer 和 X-VAG-Lease-Id。每次 Upgrade 独立鉴权并共享原有失败限流。控制、数据和事件使用同一 SSH 正向隧道的独立连接。不要在浏览器渲染进程中传递授权。服务端不接受自选地址、环境变量、启动命令或 mcpBridge。

创建请求为 NativeCreate，公共字段包括 version 为 1、nodeId、bootId、runId、bindingId、cli、remotePart、transport、permissionMode 和 timeoutSec（1–3600）。仅支持协商通过的 plan、default、auto。runId 使用随机 UUID，bindingId 为不含路径或账号的绑定标识。

- `role` 追加 `profileId`、`profileInstanceId` 和本机工程的 `workspaceKey`。标准 Codex 还需 `workspaceRootDigest` 和对应的 `accountRevision` 或 `apiRevision`，两种修订不能混用。账号修订取自 `accountBinding.revision`，接口修订取自 `api.revision`。角色端复核实例、凭据状态、授权归属和接口目标。启动提交 `message`、可选 `model / effort / systemPrompt`。Codex 另需独立的 `execAuth`，用 32 随机字节的 base64url 表示。当前原生轮次为临时线程，不接收 `sessionId` 或图片。
- `workspaceRootDigest` 是工程端预期的 `environment/info.cwd` 原始 file URI 按 UTF-8 计算的 SHA-256 小写十六进制。应在客户端独立核对唯一授权根并按工程端的 URI 表示生成摘要，不能先转系统路径、解码百分号或随意增删尾斜线。它与工程身份 `workspaceKey` 分开校验，不能替代工程端的访问控制。
- `executor` 追加 `vpsWorkspace`，首次返回 `workspaceKey`，后续由客户端保存并以 `expectedWorkspaceKey` 回传。Codex 创建时仅提交 `execAuthDigest`，取上述令牌字符串的 SHA-256 小写十六进制。启动仅接受空对象。标准服务将目标工程挂载为 `/workspace`，本机角色应验证 `file:///workspace`。收到 `ready` 并核对工程环境后才可提交本机角色的消息。
- Codex 使用 `codex-exec-ws`。角色通过 `environment/add`、`environment/info` 和独立的工作根校验绑定本轮环境。Claude Code 使用 `claude-mcp-stdio`，仅开放协商范围内的 MCP 工具。工程端不传入槽位 HOME。没有经核验的隔离启动器时不启动官方进程。

### 状态和失败处理

NativeLease 含 nodeId、bootId、runId、bindingId、workspaceKey、leaseId、expiresAt、state、lastSeq 和可选 reason。SSE 带 runId、leaseId 及从 1 递增的 seq。ready 事件回传绑定、工作根标识、方向、CLI、传输、权限和特性。角色可报告文本、思考、工具、用量、会话标识、approval 和 question。审批 decision 为 approve 或 deny。问题 answers 是字符串数组。

租约 30 秒失联回收，建议每 10 秒续期。启动限时 15 秒，续期不突破整轮上限。正常释放由宿主确认排空及进程退出。取消先返回 cancelling。断线、撤销、过期和关闭服务均触发回收。终态 completed、released、aborted、failed 保留 10 分钟，内存最多 1024 份。清理未确认时标记 unknown 和 CLEANUP_UNCONFIRMED，保留资源锁。released 只说明执行器已释放。查无记录和服务重启均不意味着工程未改动。

### 执行前核验与回收

`attached` 只表示已认证并锁定连接。受控角色宿主须提供 `controlledHandshake` 和绑定本轮 leaseId 的 `handshakeOnly`。标准 Codex 角色预检期间只允许本轮 WebSocket 鉴权、`initialize`、`initialized`、`environment/info` 和匹配回执。提前到达的工具数据、错误顺序、超限帧及未完成的握手会终止通道，不缓存重发。复核进程隔离、凭据、工程、授权和有效期后才开放转发。模型消息在 `thread/start` 确认唯一工作根、可写范围、网络和审批策略后提交。角色进程只连接本轮执行通道和受控 Responses 转发，执行器不接收模型凭据。

Codex 的 `permissions` 只公布与宿主逐档实测 `verifiedPermissions` 的交集。工作根变化返回 `BINDING_CHANGED`，沙箱或审批策略不匹配返回 `CAPABILITY_UNAVAILABLE`。受支持版本已在本机 Linux 隔离环境用官方 CLI 与模拟模型进行双向验证。真实 OAuth、SSH 跨系统路径与客户端工程隔离仍需单独验收。

Claude 的工具范围取权限档、不可变宿主证明和本轮 MCP 发现结果的交集。分页完成前暂停调用，重新发现只能缩小权限，来源重启须重新建立租约。普通 v1 工作区运行与原生工程租约通过规范路径段及目录身份共同排斥父子目录和同一目录，独立兄弟工程可以并行。

NativeLease.cleanupConfirmed 是可选布尔字段。清理等待 5 秒后若仍未确认，状态为 unknown，原因是 CLEANUP_UNCONFIRMED，expiresAt 为 0 表示不能按时间解锁。只有原清理任务明确确认整组退出，且持有者、资源锁及启动代次仍匹配时才释放。可查询到 cleanupConfirmed 为 true，此时明确取消返回 aborted，工程结果不确定时仍返回 unknown / RESULT_UNCONFIRMED。SSE 不补发第二次终态。长期未确认时由管理员核对原进程组和工作树，不能据主进程退出或计时器到期强行解锁。

遇到 CAPABILITY_UNAVAILABLE 或 ISOLATION_UNAVAILABLE 时不自动降级。BINDING_CHANGED 需要重新核对工程或账号。LEASE_EXPIRED、CHANNEL_LOST 后查询原状态，禁止自动重放工具请求。TOOL_FAILED 与账号登录状态相互独立。
