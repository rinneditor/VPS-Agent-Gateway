# VAG v1 协议

协议版本为 `1.0`。默认 API 地址为 `http://127.0.0.1:8000`，桌面端通过 SSH 正向转发访问。所有端点要求 `Authorization: Bearer <VAG_TOKEN>`。JSON 请求使用 `Content-Type: application/json`。字段名采用 camelCase，时间戳为 Unix 毫秒。

## 端点

| 方法与路径 | 请求 | 成功响应 |
| --- | --- | --- |
| `GET /v1/info` | 空 | `NodeInfoResponse`，包含协议和网关版本、时区、CLI 能力、`profiles: string[]`、浏览器状态、原生桌面状态与防护参数 |
| `GET /v1/profiles` | 空 | `{ profiles: ProfileSummary[] }`，含槽位元数据、占用状态、活跃运行 ID 和缓存状态 |
| `POST /v1/profiles/{id}` | `{ cli }`，CLI 为 `claude-code`、`codex` 或 `antigravity` | `201`，`ProfileRecord` 含 `id`、`cli`、`createdAt`。同 ID 和 CLI 重试会返回原记录 |
| `GET /v1/profiles/{id}/auth` | 空 | `ProfileAuthStatus`，状态为 `authenticated`、`unauthenticated`、`expired` 或 `unknown`，可含脱敏 `accountHint`、`updatedAt`、`detail` |
| `POST /v1/profiles/{id}/logout` | 空或 `{ clearBrowserCache? }` | `{ status: "logged_out", profileId, clearedBrowserCache }`。清除该槽位的 CLI 凭据 |
| `DELETE /v1/profiles/{id}` | 空 | `{ status: "deleted", profileId }`。等待该槽位的活跃进程和授权盒退出后清理目录 |
| `POST /v1/browser/start` | `{ profileId, idleTimeoutSec? }` | `{ status: "running", profileId, width, height, expiresAt }` |
| `POST /v1/browser/stop` | 空或 `{ profileId?, clearCache? }` | `{ status: "stopped" }`，指定槽位时只关闭该槽位的浏览器，支持重复调用 |
| `POST /v1/browser/clipboard` | `{ profileId }` | `{ text }`，用户主动请求时读取当前授权浏览器的短文本剪贴板，最多 512 字符 |
| `GET /v1/browser/stream` | 空 | `BrowserStreamEvent` 流，同一时间允许一个观看者 |
| `POST /v1/browser/input` | `BrowserInputRequest` | `{ ok: true }`，向当前标签派发受控输入 |
| `POST /v1/browser/tab` | `{ profileId, tabId }` | `{ ok: true }`，激活标签并切换画面 |
| `POST /v1/profiles/{id}/login` | `{ mode?, clearBrowserCacheOnComplete? }` 或空。默认 `remote-browser`，需先打开同槽位授权盒。`client-proxy` 直接启动 CLI 登录 | `LoginStreamEvent` 流 |
| `POST /v1/profiles/{id}/login/callback` | `{ callbackUrl }` 或托管回调的 `{ code, state? }` | `{ ok: true }`，回调已递交给活跃的 `client-proxy` 登录进程 |
| `POST /v1/runs` | `RunChatRequest` | `RunStreamEvent` 流 |
| `GET /v1/runs` | 空 | `{ runs: ActiveRunInfo[] }`，列出当前活跃的运行 |
| `POST /v1/runs/{runId}/cancel` | 空 | `{ status: "cancelling", runId }`。进程退出并清理后，运行流发出 `aborted` |
| `GET /v1/workspaces` | 空 | `{ workspaces: string[] }`，列出配置数据目录下 `workspaces/` 的一级目录 |

槽位 ID 以字母或数字开头，后续可含下划线和连字符，长度最多 64，且须避开系统保留名。

## 原生 RDP 桌面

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

`GET /v1/profiles` 每项含 `id`、`cli`、`createdAt`、`busy`、`activeRunIds`、`hasBrowserCache`。`busy` 表示有在途槽位操作。`activeRunIds` 只包含 API 当前跟踪的运行。`hasBrowserCache` 表示有效的 `chrome/` 目录非空。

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

客户端通过 SSH `-L 127.0.0.1:18000:127.0.0.1:8000` 访问 API，工具桥可在同一连接增加回环 `-R`。两种登录模式都可让 SSH 的 `ProxyCommand` 通过本机 HTTP CONNECT 或 SOCKS5 代理接入 Hysteria2 或 AnyTLS 443 链路。代理服务与 SSH 同机时，在 VPS 的 `/etc/hosts` 配置 `127.0.0.1 vag-ssh.internal`，将代理连接目标设为该名称，让 VPS 上的代理走 IPv4 回环访问 SSH。SSH 使用原别名的已知主机密钥校验身份。

`remote-browser` 在 VPS 启动 Chrome，通过 API 传输画面和输入。开启授权盒后调用 `/login`，登录终止时服务端关闭该槽位的授权浏览器。`client-proxy` 在本机启动带独立临时配置的常规 Chrome 或 Edge，由用户操作浏览器。网页出口可复用同一 VPS 的回环代理，也可另起 SSH 连接启用 `-D 127.0.0.1:18080`。两个 SSH 连接可用 `Compression=no` 与 `ControlPath=none` 关闭压缩和复用。

SSH 连接代理与网页登录代理可独立配置。SSH 端口与主机密钥由别名配置指定，代理连接目标可使用安全主机名或 IPv4，例如 `vag-ssh.internal`。

`validateLocalProxyUrl` 从 `vps-agent-gateway/client` 导出，接受 `http:`、`socks5:`、`socks5h:` 与明确的 `1–65535` 端口。主机限定为 `127.0.0.1` 或 `localhost`，返回值统一使用 `127.0.0.1`。浏览器启动时将 `socks5h:` 写作 `socks5:`。

向浏览器导航 OAuth 之前，客户端必须比较同一个隔离窗口经代理探测到的公网 IPv4 与目标 VPS 直连探测到的公网 IPv4。只有两个有效地址完全相同，才发起 `client-proxy` 并打开登录流返回的 `auth_url`。代理客户端的路由规则需要保证登录站点和探测站点使用同一 VPS。授权 URL 和回调都按敏感数据处理。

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

登录流先发出 `waiting`。远端授权盒导航后发出 `browser_opened`，本机隔离窗模式发出 `auth_url`。`auth_url` 只在 `client-proxy` 模式发出，含 `url` 和 `callback`。登录流以 `succeeded`、`failed` 或 `aborted` 结束。登录事件含 `profileId`，成功事件附 `auth`，失败事件附错误码和消息，取消事件附 `reason`。远端登录结束后自动关闭授权盒。

`completed`、`aborted` 和 `error` 结束运行流。客户端断开运行或登录 SSE 时，网关中止对应的 CLI 操作。在 POSIX 上，CLI 以独立进程组运行，取消时先发 `SIGTERM`，宽限 3 秒后对仍存活的进程组发 `SIGKILL`。

Codex 将带 `item.id` 的 `item.updated` 文本和推理快照按增长前缀推送。`item.completed` 补齐尚未发送的尾部，也兼容只提供完成事件的版本。

| CLI 运行错误码 | 含义 |
| --- | --- |
| `CLI_AUTH_EXPIRED` | 槽位需要登录，或凭据已经失效 |
| `CLI_QUOTA_EXCEEDED` | 上游配额用尽或触发速率限制 |
| `CLI_MODEL_UNAVAILABLE` | 请求的模型不可用 |
| `CLI_SESSION_NOT_FOUND` | 指定会话找不到或无法继续 |
| `CLI_RUN_FAILED` | CLI 运行失败 |
| `CLI_UNAVAILABLE` | VPS 缺少所需的 CLI |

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

`client.listProfiles(signal)`、`client.logout(id, input, signal)` 和 `client.listRuns(signal)` 管理槽位及活跃运行。关闭授权盒可用 `client.stopBrowser(signal, { profileId, clearCache: true })`。原有的 `client.stopBrowser(signal, profileId)` 继续支持。

## 可选能力与并发控制

网关使用 `protocolVersion: "1.0"`。客户端通过 `GET /v1/info` 的可选 `capabilities: string[]` 判断支持范围。缺少该字段时按旧网关处理。可选 `buildId` 为发布构建的源码打包结果与版本的 SHA-256 前 16 位，供区分同版构建。完整产物校验仍以文件 SHA-256 为准。

| 能力 | 语义 |
| --- | --- |
| `idle-delete` | 新建槽位及列表记录返回 `instanceId`，旧槽位按既有创建时间派生兼容值。调用 `POST /v1/profiles/{id}/delete-if-idle`，请求体为 `{ instanceId }`。同一槽位互斥区内核验实例和占用，冲突时返回 409，不中止现有作业。成功响应与原 DELETE 一致 |
| `browser-session` | 客户端为本轮远端登录随机生成 32 至 64 个字母、数字、下划线或连字符，通过 `X-Vag-Browser-Session` 在浏览器启动、画面、输入、切签、剪贴板、停止及远端登录时携带。授权盒存在时，标识不同或缺失返回 409。标识只保存在内存，无此标识的旧会话继续按旧协议使用 |
| `strict-auth` | AGY 要求明确登录标志或已识别的用量响应。Codex 状态命令结果不明时，凭据文件存在也返回 `unknown`。结果不明不能视作登录成功 |

SDK 调用 `client.deleteIdleProfile(id, instanceId, signal)`，条件失败时不得自动降级到原有强制删除。调用 `client.withBrowserSession(randomUUID())` 获得本轮专用客户端，用它执行所有相关调用。浏览器会话标识防止控制请求串到另一轮，不能代替网关 Bearer 鉴权或隔离持有同一令牌的管理员。原有 DELETE 仍能强制结束任务和删除槽位。

从 `vps-agent-gateway/rdp` 导入 `probeRdpTlsFingerprint({ port, timeoutMs, signal })`，仅在 Node 主进程运行。函数在本机回环转发端口完成 X.224 与 TLS，返回证书 DER 的 SHA-256 小写十六进制。应用须另行核对 API 和已确认的信任记录。
