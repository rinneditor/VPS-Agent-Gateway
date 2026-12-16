<h1 align="center">
  <img src="docs/images/vag.png" alt="" width="62" height="62"><br>
  VPS Agent Gateway
</h1>

<p align="center">
  <strong>简体中文</strong> · <a href="README.en.md">English</a>
</p>

<p align="center">
  <a href="https://github.com/rinneditor/VPS-Agent-Gateway/releases/latest"><img src="https://img.shields.io/github/v/release/rinneditor/VPS-Agent-Gateway?logo=github&amp;label=Release&amp;color=0D9488&amp;style=flat&amp;labelColor=334155" alt="Release"></a>
  <img src="https://img.shields.io/badge/Desktop-Windows-3275CC?style=flat&amp;labelColor=334155" alt="Desktop Windows">
  <img src="https://img.shields.io/badge/Server-Linux-7665BC?style=flat&amp;labelColor=334155" alt="Server Linux">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-54758B?style=flat&amp;labelColor=334155" alt="License MIT"></a>
</p>

<p align="center">
  <strong>让 Agent 和浏览器一起在 VPS 上运行。</strong><br>
  Claude Code · Codex · Antigravity
</p>

<p align="center">
  <a href="https://github.com/rinneditor/VPS-Agent-Gateway/releases/latest"><img src="docs/buttons/windows.png" width="197" height="40" alt="下载 Windows x64 版"></a>
  <a href="desktop/README.md#从源码构建"><img src="docs/buttons/source.png" width="147" height="40" alt="从源码构建"></a>
</p>

<p align="center">
  <a href="#连接第一台-vps">快速开始</a> · <a href="#登录-agent">账号登录</a> · <a href="#为远程桌面加速">加速</a> · <a href="desktop/README.md">桌面手册</a> · <a href="docs/server.md">服务端</a>
</p>

<p align="center">
  <img src="docs/images/desktop.png" width="860" alt="VAG Desktop 连接东京工作站，显示远程桌面入口、线路延迟和三个 Agent 的登录状态"><br>
  <sub>VAG Desktop · 节点与账号均为示例</sub>
</p>

在 Windows 上选一台 VPS，可以打开完整桌面，也可以只看登录页面。两种方式都用 VPS 的网络访问网页、解析域名。即使本机换了网络，重新连接后也能回到原来的远端会话。

## 连接第一台 VPS

在 Windows x64 上安装 [VAG Desktop](https://github.com/rinneditor/VPS-Agent-Gateway/releases/latest)，确认系统已有 OpenSSH 客户端。准备一台 Ubuntu 22.04、24.04 或 26.04 x86_64 主机，以及一个能用 SSH 公钥登录、具备免密 sudo 权限的普通用户。[安装包校验](desktop/README.md#安装与校验) · [部署条件](desktop/README.md#部署条件)

<p align="center">
  <img src="docs/images/connect.png" width="396" alt="添加节点，填写显示名称、服务器地址和 SSH 用户名，选择私钥">
  <img src="docs/images/initialize.png" width="396" alt="节点初始化，已勾选 VAG 服务端、XFCE 远程桌面和桌面自动登录"><br>
  <sub>从「直接连接」开始，保存节点后自动检查 VPS 上已有的组件。</sub>
</p>

1. **添加节点。** 填写 IP 或域名、SSH 用户名和端口，选好私钥。已有 SSH 别名也可以直接使用。首次保存时，通过服务商控制台核对主机指纹。
2. **一键部署。** 在「初始化」里选择 VAG 服务端、远程桌面和桌面自动登录。桌面自动登录使用独立用户 `vag-desktop`，要求 SSH 已关闭密码和键盘交互认证。
3. **打开远程桌面。** 在主页点「打开远程桌面」，核对 RDP 证书后即可使用 XFCE。你可以全屏、分离窗口，或点「管理」切回节点列表。

<details>
<summary>只有服务商给的初始密码，怎么开始？</summary>

在侧栏选择「生成 SSH 密钥对」，将公钥导入服务商控制台，给普通用户配置公钥登录和免密 sudo。私钥保存在本机，添加节点时选择对应的私钥文件。[密钥管理与首次连接](desktop/README.md#生成-ssh-密钥对)

</details>

## 登录 Agent

**只需要登录时，打开轻量授权盒。** 先在 VPS 上安装对应的 CLI。连接网关后，点击「新建槽位」，选择 CLI 并给槽位取名。随后点击「轻量授权盒」下的「选择槽位」，就能操作 VPS 上的 Chrome。

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/authorization.png">
    <img src="docs/images/select-profile.webp" width="710" alt="从节点主页的轻量授权盒进入选择槽位，指向 Antigravity 的 lab 槽位">
  </picture><br>
  <sub>也可以在账号行直接点「授权盒登录」。授权后点「核验」查看登录结果。</sub>
</p>

- **需要终端和浏览器一起用**，打开远程桌面。窗口支持双向剪贴板。
- **只想取回一段文字**，在授权盒中复制，再点「复制到本机」。
- **希望使用本机浏览器**，在槽位的更多菜单里选「本机隔离登录」。它使用独立的 Chrome 或 Edge 配置，保留 Windows 的系统时区。

每个槽位单独保存 CLI 凭据、会话和浏览器缓存。同一网关的 CLI 以同一个系统用户运行。[账号与任务](desktop/README.md#账号与任务)

## 为远程桌面加速

画面卡顿时，点击「检测线路」查看往返延迟。要更换线路，先断开节点，再在「节点设置」中选择 **VPB 加速**。VAG Desktop 为该节点启动独立的 sing-box 客户端，支持 Hysteria2 和 AnyTLS。

<p align="center">
  <img src="docs/images/routes.png" width="480" alt="VPB 线路设置，协议为自动选择，加速范围为仅远程桌面"><br>
  <sub>选择「仅远程桌面」时，网关和轻量授权盒继续走原来的 SSH 线路。</sub>
</p>

VPB 可按需安装，默认使用 TCP 和 UDP 443。RDP 通过 SSH 隧道连接，只在 VPS 的回环地址监听。[线路配置](desktop/README.md#每个节点的线路) · [VPB 项目](https://github.com/rinneditor/VPS-Proxy-Bundle)

## 开发与接入

[从源码构建](desktop/README.md#从源码构建) · [服务端部署](docs/server.md#ubuntu-原生安装) · [插件接入](docs/server.md#插件对接) · [API 协议](docs/PROTOCOL-v1.md) · [架构设计](docs/VPS-Agent-Gateway-Architecture.md) · [MIT 许可证](LICENSE)
