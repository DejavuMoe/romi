# romi

<img src="docs/public/logo.svg" alt="romi logo" width="56" height="56">

[![CI](https://github.com/DejavuMoe/romi/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/DejavuMoe/romi/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**English** · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · [日本語](README.ja.md)

Self-hosted monitoring for Linux hosts. One Hub collects CPU, load, RAM/ZRAM/Swap, disk, network, connections and
processes from many hosts, keeps minute and hourly history, runs TCP checks, and sends alerts through Telegram or a webhook.

- **Hub**: a single Rust binary with an embedded DuckDB, admin panel and public status page. No external database.
- **Agent**: one per host. It only collects and probes, never runs remote commands, and installs the exact version its Hub serves.
- **Status page**: off by default; anonymous visitors never see IPs, hostnames, notes or credentials.
- **Platforms**: Linux x86_64 / ARM64. The Hub needs glibc 2.36+ and systemd behind an HTTPS reverse proxy; Agents run under systemd, OpenRC (Alpine) or Docker.

## Screenshots

![Status page overview](docs/public/screenshots/overview.webp)

| Cards view | List view |
| --- | --- |
| ![All nodes in card view](docs/public/screenshots/nodes-cards.webp) | ![All nodes in list view](docs/public/screenshots/nodes-list.webp) |

| Node detail | World map |
| --- | --- |
| ![Node detail and history charts](docs/public/screenshots/node-detail.webp) | ![World map with node locations](docs/public/screenshots/world-map.webp) |

## Install

Download the Hub archive for your CPU from [Releases](https://github.com/DejavuMoe/romi/releases), verify it, and run the bundled installer:

```sh
sudo sh romi-hub/deploy/hub/install.sh --site https://hub.example.com
```

The [Quick start](docs/en/quick-start.md) walks through verification, the HTTPS proxy, the first sign-in and the first host.

## Documentation

| Topic | Document |
| --- | --- |
| Nodes, checks, alerts, status page | [Daily use](docs/en/guide.md) |
| Proxy, services, Docker, common adjustments, upgrade, uninstall | [Deployment and upgrade](docs/en/deployment.md) |
| Every option, default and limit | [Configuration reference](docs/en/configuration.md) |
| Retention, backup, restore and maintenance | [Storage](docs/en/storage.md) |
| Authentication, anonymous access and credentials | [Security](docs/en/security-baseline.md) |
| Everything else | [Documentation index](docs/en/README.md) |

The Simplified Chinese pages in [`docs/`](docs/README.md) are authoritative; translations are synchronized at each release.

## Development and feedback

Contributor documentation is in Simplified Chinese: the [development guide](docs/engineering.md) and the [check commands](docs/testing.md).
Report bugs and ideas in [GitHub Issues](https://github.com/DejavuMoe/romi/issues), and security issues privately as described in [SECURITY.md](SECURITY.md).

## License

romi is maintained by Dejavu Moe and released under the [MIT](LICENSE) license. Third-party components shipped in the
binaries and their licenses are listed in [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt), summarized in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
