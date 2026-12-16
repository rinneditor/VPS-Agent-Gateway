<h1 align="center">
  <img src="docs/images/vag.png" alt="" width="62" height="62"><br>
  VPS Agent Gateway
</h1>

<p align="center">
  <a href="README.md">简体中文</a> · <strong>English</strong>
</p>

<p align="center">
  <a href="https://github.com/rinneditor/VPS-Agent-Gateway/releases/latest"><img src="https://img.shields.io/github/v/release/rinneditor/VPS-Agent-Gateway?logo=github&amp;label=Release&amp;color=0D9488&amp;style=flat&amp;labelColor=334155" alt="Release"></a>
  <img src="https://img.shields.io/badge/Desktop-Windows-3275CC?style=flat&amp;labelColor=334155" alt="Desktop Windows">
  <img src="https://img.shields.io/badge/Server-Linux-7665BC?style=flat&amp;labelColor=334155" alt="Server Linux">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-54758B?style=flat&amp;labelColor=334155" alt="License MIT"></a>
</p>

<p align="center">
  <strong>Run your AI agents and browser on the same VPS.</strong><br>
  Claude Code · Codex · Antigravity
</p>

<p align="center">
  <a href="https://github.com/rinneditor/VPS-Agent-Gateway/releases/latest"><img src="docs/buttons/windows-en.png" width="218" height="40" alt="Download for Windows x64"></a>
  <a href="#build-from-source"><img src="docs/buttons/source-en.png" width="165" height="40" alt="Build from source"></a>
</p>

<p align="center">
  <a href="#connect-your-first-vps">Quick start</a> · <a href="#sign-in-to-an-agent">Sign in</a> · <a href="#speed-up-remote-desktop">Remote desktop acceleration</a> · <a href="#build-from-source">Build</a>
</p>

<p align="center">
  <img src="docs/images/desktop.png" width="860" alt="VAG Desktop showing three example servers, connection latency, and sign-in status for three agents"><br>
  <sub>VAG Desktop for Windows · Sample servers and accounts</sub>
</p>

Choose a VPS from Windows and open its full desktop or just the browser window you need to sign in. In both modes, the browser uses the VPS network for web requests and DNS lookups. If you switch networks on your PC, reconnect to pick up your remote desktop session.

## Connect your first VPS

Install [VAG Desktop for Windows x64](https://github.com/rinneditor/VPS-Agent-Gateway/releases/latest) and make sure the Windows OpenSSH client is available. One-click setup supports Ubuntu 22.04, 24.04, and 26.04 on x86_64. Use a non-root account with SSH public-key access and passwordless `sudo`.

<details>
<summary>Verify the Windows installer with PowerShell</summary>

The installer is unsigned. Download the installer and its matching `.sha256` file from the same release. For v1.1.1, run these commands in the download folder before opening the installer.

```powershell
$setup = Get-Item '.\VAG-Desktop-Setup-1.1.1.exe'
$expected = (Get-Content -LiteralPath ($setup.FullName + '.sha256') -Raw).Trim().Split(' ')[0]
if ((Get-FileHash -LiteralPath $setup.FullName -Algorithm SHA256).Hash -ne $expected) {
    throw 'SHA-256 mismatch'
}
'Checksum verified'
```

</details>

<p align="center">
  <img src="docs/images/connect.png" width="396" alt="Add a server using an address, SSH username, port, and private key">
  <img src="docs/images/initialize.png" width="396" alt="Select the gateway, XFCE desktop, and automatic desktop sign-in"><br>
  <sub>The app checks installed components when you save a server. Chinese labels below match the interface.</sub>
</p>

1. **Add a server (添加节点).** Choose Direct connection (直接连接). Enter the IP address or domain, SSH username, and port, then select your private key. You can also use an existing SSH alias. On first connection, compare the SSH host fingerprint with the one shown in your provider’s console.
2. **Deploy the components.** Open Initialize (初始化), select the gateway, remote desktop, and automatic desktop sign-in, then click 一键部署. Automatic sign-in uses a separate account called `vag-desktop` and requires both password and keyboard-interactive SSH authentication to be disabled.
3. **Open the desktop (打开远程桌面).** On first connection, run `node ~/.vag/bin/vag.mjs desktop status --json` in a trusted SSH session and compare the RDP certificate fingerprint. Once connected, use XFCE in the main window, go full screen, or detach it. Click 管理 to return to your server list.

<details>
<summary>What if my provider only gave me a password?</summary>

Choose Generate SSH key pair (生成 SSH 密钥对) in the sidebar. Import the public key through your provider’s console and configure public-key login and passwordless `sudo` for a non-root account. Keep the private key on your PC and select it when adding the server.

</details>

## Sign in to an agent

Install the agent CLI on your VPS. Connect to the gateway, click New profile (新建槽位), choose a CLI, and name the profile. To open Chrome on the VPS without starting a full desktop session, click 选择槽位 under 轻量授权盒.

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/authorization.png">
    <img src="docs/images/select-profile.webp" width="710" alt="Opening the remote sign-in window and pointing to the lab profile for Antigravity">
  </picture><br>
  <sub>Open a profile directly with 授权盒登录. After signing in, click 核验 to check the CLI’s login status.</sub>
</p>

- **Use the terminal and browser together** in the full remote desktop. The clipboard works in both directions.
- **Copy text back to Windows** by copying it in the remote sign-in window and clicking 复制到本机.
- **Use a local browser** by choosing 本机隔离登录 from the profile menu. This opens a separate Chrome or Edge profile on Windows and keeps your PC’s time zone.

Each profile has its own CLI credentials, sessions, and browser cache. All CLIs on a gateway run under the same operating system account.

## Speed up remote desktop

If the desktop feels slow, click 检测线路 to measure round-trip latency. To try a different route, disconnect the server, open Node settings (节点设置), and choose VPB 加速. VAG Desktop starts a dedicated sing-box client for that server, with support for Hysteria2 and AnyTLS.

<p align="center">
  <img src="docs/images/routes.png" width="480" alt="VPB settings with automatic protocol selection and acceleration limited to the remote desktop"><br>
  <sub>Choose 仅远程桌面 to keep the gateway and sign-in window on their existing SSH route.</sub>
</p>

[VPS Proxy Bundle](https://github.com/rinneditor/VPS-Proxy-Bundle) is optional. It uses TCP and UDP port 443 by default. RDP listens only on the VPS loopback interface and travels through an SSH tunnel.

## Build from source

On Windows x64, use Node.js 22.12 or a compatible newer version. The Windows build uses the .NET Framework compiler. The TLS tests generate temporary certificates with OpenSSL, including the copy bundled with Git for Windows.

Run these commands from the repository root.

```powershell
npm ci
npm run build
npm test
cd desktop
npm ci
npm run typecheck
npm test
npm run package
```

The installer and unpacked app are written to `release/` at the repository root. If Electron is missing, run `node node_modules/electron/install.js` from `desktop/` before packaging.

### Further reading

The guides below are in Simplified Chinese.

[Desktop guide](desktop/README.md) · [Server setup](docs/server.md#ubuntu-原生安装) · [Plugin integration](docs/server.md#插件对接) · [API reference](docs/PROTOCOL-v1.md) · [Architecture](docs/VPS-Agent-Gateway-Architecture.md)

[MIT license](LICENSE)
