<div align="center">

<img src="assets/logo.png" width="96" alt="Tachyon logo" />

# Tachyon

**A fast, good-looking desktop client for [sing-box](https://github.com/SagerNet/sing-box).**
Windows · macOS · Linux

[![Release](https://img.shields.io/github/v/release/johnay0/tachyon?color=8b7bff&label=release)](https://github.com/johnay0/tachyon/releases/latest)
[![CI](https://github.com/johnay0/tachyon/actions/workflows/ci.yml/badge.svg)](https://github.com/johnay0/tachyon/actions/workflows/ci.yml)
[![License: GPL v3](https://img.shields.io/badge/license-GPLv3-22d3ee)](LICENSE)

<img src="docs/home-on-dark.png" width="820" alt="Tachyon dashboard" />

</div>

---

Tachyon is a proxy client that runs the **official, unmodified sing-box core**. It is not a fork or a patched build: every installer ships the release binary exactly as published on SagerNet's GitHub releases, and the app drives it through sing-box's own Clash API. The app is written in TypeScript with SolidJS on a small Tauri shell: no bundled browser engine, a ~70 KB (gzipped) UI and a ~10 MB native shell.

It is a rewrite of [Throne](https://github.com/throneproj/Throne) (formerly Nekoray) for desktop. It keeps the ideas that make Throne useful and drops the C++/Qt baggage.

## Features

**Connecting**
- One click to connect, with **instant server switching** on a running core and no restart.
- **System proxy** (Windows, macOS, GNOME and KDE) or **TUN mode** to capture every app, with a one-time privilege grant (no admin prompt on every connect).
- **Rule / Global / Direct** modes, switchable live.
- An **Auto** server in every group that always uses the fastest one (urltest).
- A server with settings sing-box cannot load is **skipped and marked**, instead of stopping the whole group from connecting. If the core ever crashes, Tachyon reconnects.
- Live traffic graph, totals, core memory, and your exit IP and location.

**Servers**
- Protocols: **VLESS** (including Reality and Vision), **VMess**, **Trojan**, **Shadowsocks** (including 2022 and plugins), **Hysteria2** (port hopping), **Hysteria**, **TUIC**, **AnyTLS**, **WireGuard**, **NaïveProxy**, **SSH**, **SOCKS** and **HTTP(S)**.
- Transports: WebSocket, gRPC, HTTP/2, HTTPUpgrade and QUIC. Plus uTLS fingerprints, ECH and multiplexing (smux, yamux, h2mux).
- Import from **share links, base64 subscriptions, Clash / Mihomo YAML, sing-box JSON and SIP008**. Paste a whole batch with **Ctrl+V** on any page. Subscription links made for Clash, sing-box and Hiddify work too.
- **Subscriptions**: auto-update at the interval the provider asks for (or your own), traffic and expiry bar, custom User-Agent, and updates through the proxy.
- **Proxy chains**: tunnel through any number of hops.
- Concurrent latency tests that run through the real core (a real URL test, not a TCP ping).
- QR and link sharing, sort, de-duplicate, and remove dead servers, with undo.
- A form editor for every protocol, plus a raw JSON editor and a **Validate** button that asks sing-box itself.

**Routing**
- Presets: Global, Bypass LAN, Bypass China, Bypass Iran and Bypass Russia.
- Your own rules with matchers for domains, suffixes, keywords, regex, `geosite:`, `geoip:`, IP/CIDR, process name or path, port, network and protocol. Each rule sends traffic to proxy, direct or block.
- Ad blocking, LAN bypass, and an optional resolve-for-IP-rules setting.
- DNS: DoH, DoT, DoQ, HTTP/3, DHCP or the system resolver, plus **FakeIP** in TUN mode.
- Rule-sets are downloaded and cached locally from GitHub, jsDelivr or Fastly mirrors, so blocked networks can still bootstrap.

**App**
- Dark and light themes with 8 accent colours. English, 简体中文, Русский and فارسی (RTL).
- Tray icon with quick toggles and mode switching, launch at login, start minimized, close to tray.
- Live connections table (sort, filter, close) and a live log viewer. Right-click a connection to always proxy, bypass or block that site or app.
- Signed in-app updates.
- The core always dies with the app, so there are no orphaned processes, and the system proxy you had before is put back on exit.
- Servers and settings are saved safely, with a backup that is used if a file gets damaged.

<table>
  <tr>
    <td><img src="docs/servers-dark.png" alt="Servers" /></td>
    <td><img src="docs/routing-dark.png" alt="Routing" /></td>
  </tr>
  <tr>
    <td><img src="docs/home-on-light.png" alt="Light theme" /></td>
    <td><img src="docs/connections-dark.png" alt="Connections" /></td>
  </tr>
</table>

## Download

Get the latest build from **[Releases](https://github.com/johnay0/tachyon/releases/latest)**.

| Platform | File |
| --- | --- |
| Windows 10/11 (x64, ARM64) | `Tachyon_x.y.z_x64-setup.exe` / `_arm64-setup.exe` |
| macOS 11+ (Apple Silicon, Intel) | `Tachyon_x.y.z_aarch64.dmg` / `_x64.dmg` |
| Linux (x64, ARM64) | `.AppImage`, `.deb`, `.rpm` |

<details>
<summary><b>macOS: “Tachyon is damaged and can’t be opened”</b></summary>

The app is ad-hoc signed but not notarized by Apple. After moving it to Applications, run:

```sh
xattr -cr /Applications/Tachyon.app
```
</details>

<details>
<summary><b>Windows: SmartScreen warning</b></summary>

The installer is not code-signed yet. Click **More info → Run anyway**. The installer is per-user and does not need admin rights.
</details>

<details>
<summary><b>How TUN mode gets its privileges</b></summary>

TUN needs to create a network interface. Tachyon asks you **once**:

- **Linux**: copies the core into your data folder and grants it `cap_net_admin` through `pkexec setcap`. Only that binary gets the capabilities; the app itself stays unprivileged.
- **macOS**: an administrator prompt makes the copied core setuid root.
- **Windows**: Tachyon restarts itself as Administrator.

The privileged copy is checked against the bundled core and refreshed after updates.
</details>

## Build from source

You need Node 22+, Rust (stable), and on Linux the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) (`libwebkit2gtk-4.1-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`).

```sh
git clone https://github.com/johnay0/tachyon && cd tachyon
npm ci
npm run fetch-core        # downloads the official sing-box for your platform
npm run tauri dev         # run
npm run tauri build       # installers in src-tauri/target/release/bundle
npm test                  # parsers + config builder, validated by `sing-box check`
cargo test --manifest-path src-tauri/Cargo.toml   # storage, system proxy, rule-set checks
```

Run `npm run dev` on its own to get a browser preview with mock data, which is handy for UI work.

### How it fits together

```
src/                    SolidJS + TypeScript UI and all app logic
  lib/links.ts          share-link parsers/serializers (vless://, hy2://, …)
  lib/subscription.ts   subscription formats (base64, Clash YAML, sing-box JSON, SIP008)
  lib/config.ts         profile + routing → sing-box 1.14 config
  lib/engine.ts         connect/disconnect, latency tests, subscriptions, rule-sets
  lib/clash.ts          Clash API client (REST + WebSocket streams)
src-tauri/              thin Rust shell: process supervision, system proxy, TUN privileges, tray
scripts/fetch-core.mjs  pulls the pinned sing-box release and verifies its SHA-256
                        ("singbox" in package.json + scripts/core-checksums.json)
```

## Credits

- [sing-box](https://github.com/SagerNet/sing-box) by SagerNet, the core that does all the real work.
- [Throne](https://github.com/throneproj/Throne), which Tachyon's feature set is based on.
- [Tauri](https://tauri.app) and [SolidJS](https://solidjs.com).

## License

[GPL-3.0-or-later](LICENSE). sing-box is distributed under its own GPL-3.0-or-later license with name-use restrictions, and Tachyon ships it unmodified.
