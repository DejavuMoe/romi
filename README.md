# romi

<img src="docs/public/logo.svg" alt="romi logo" width="56" height="56">

[![CI](https://github.com/DejavuMoe/romi/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/DejavuMoe/romi/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**English** · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · [日本語](README.ja.md)

Self-hosted monitoring for Linux hosts. One Hub collects CPU, load, RAM/ZRAM/Swap, disk, network, connections and
processes from many hosts, keeps minute and hourly history, runs TCP checks, and sends alerts through Telegram or a webhook.

- **Hub**: a single Rust binary with an embedded DuckDB, admin panel and public status page. No external database.
- **Agent**: one per host. It only collects and probes; it never runs remote commands. Each host installs the exact version its Hub serves.
- **Platforms**: Linux x86_64 / ARM64.

The detailed documentation under [`docs/`](docs/en/README.md) is available in English, Simplified Chinese, Traditional Chinese and Japanese. The Simplified Chinese pages are the source; per-version verification records exist only in Simplified Chinese.

## How it works

```mermaid
flowchart LR
    Browser["Browser<br/>/admin/ and status page"] -->|HTTPS| Proxy["Reverse proxy<br/>Nginx / Caddy"]
    Proxy -->|"127.0.0.1:28080"| Hub["romi Hub<br/>+ DuckDB"]
    A1["romi Agent<br/>(systemd)"] -->|"WSS, outbound only"| Proxy
    A2["romi Agent<br/>(OpenRC / Alpine)"] -->|"WSS, outbound only"| Proxy
    A3["romi Agent<br/>(Docker)"] -->|"WSS, outbound only"| Proxy
    Hub -->|alerts| Notify["Telegram / Webhook"]
```

- The Hub listens on loopback only. A reverse proxy terminates HTTPS in front of it.
- Agents open the connection to the Hub; monitored hosts need no inbound ports.
- Agents trust public CAs only, so the Hub domain needs a publicly trusted certificate (for example Let's Encrypt).

## Requirements

| Component | Requirement |
| --- | --- |
| Hub | x86_64 or ARM64 Linux with **systemd** and **glibc 2.36+** (Debian 12+, Ubuntu 24.04+). 1 GiB RAM to start. Not supported on Alpine/musl or OpenRC. |
| Domain | A domain that resolves to the Hub host, with a certificate from a public CA. Adding nodes requires an HTTPS domain; an IP or `localhost` is refused. |
| Reverse proxy | Nginx, Caddy or similar: keeps `Host`, sends `X-Forwarded-Proto` / `X-Forwarded-For`, supports WebSocket, allows request bodies of at least 8 MiB. |
| Agent | Linux x86_64 / ARM64 with systemd or OpenRC (Debian, Ubuntu, Alpine…), or Docker. Hosts with an older glibc get the static musl build automatically. |
| Tools | `curl`, `sha256sum`; [GitHub CLI](https://cli.github.com/) to verify release provenance. |

## Deployment

```mermaid
flowchart TD
    S1["1. Download and verify the Hub release"] --> S2["2. Run the Hub installer"]
    S2 --> S3["3. Configure the HTTPS reverse proxy"]
    S3 --> S4["4. Sign in to /admin/ and change the password"]
    S4 --> S5{"5. Connect hosts"}
    S5 --> M1["One host: Add node<br/>install command + token"]
    S5 --> M2["Many hosts: Bulk registration<br/>one key, 1-hour window"]
    S5 --> M3["Docker: compose.yml<br/>+ agent.env"]
```

### 1. Download and verify the Hub

Pick the version on [Releases](https://github.com/DejavuMoe/romi/releases). Replace `vX.Y.Z` with that version and
use `aarch64-unknown-linux-gnu` instead of `x86_64-unknown-linux-gnu` on ARM64:

```sh
gh release download vX.Y.Z --repo DejavuMoe/romi \
  --pattern 'romi-hub-vX.Y.Z-x86_64-unknown-linux-gnu.tar.gz' \
  --pattern 'SHA256SUMS-x86_64-unknown-linux-gnu'
gh attestation verify romi-hub-vX.Y.Z-x86_64-unknown-linux-gnu.tar.gz --repo DejavuMoe/romi
sha256sum --check --ignore-missing SHA256SUMS-x86_64-unknown-linux-gnu
```

### 2. Install the Hub

```sh
mkdir romi-hub
tar -xzf romi-hub-vX.Y.Z-x86_64-unknown-linux-gnu.tar.gz -C romi-hub
sudo sh romi-hub/deploy/hub/install.sh --site https://hub.example.com
```

- `--site` is the address users open: `https://` plus a domain, with no path.
- The Hub listens on `127.0.0.1:28080`; change it with `--port`.
- The installer creates the `romi` service account and the `romi-hub` systemd service, and finishes only after `/healthz` reports healthy.

### 3. Configure HTTPS

Point the domain at `127.0.0.1:28080`. Nginx:

```nginx
server {
    listen 443 ssl http2;
    server_name hub.example.com;
    ssl_certificate     /etc/letsencrypt/live/hub.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/hub.example.com/privkey.pem;
    client_max_body_size 16m;

    location / {
        proxy_pass http://127.0.0.1:28080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
}
```

Or Caddy, which obtains the certificate and sets these headers by default:

```caddyfile
hub.example.com {
    reverse_proxy 127.0.0.1:28080
}
```

Never expose port 28080 to the internet. Details for CDNs and many nodes: [Deployment · Reverse proxy](docs/en/deployment.md#reverse-proxy).

### 4. Sign in

Open `https://hub.example.com/admin/`. The username is `admin`; read the first password on the Hub host:

```sh
sudo cat /var/lib/romi/bootstrap-password
```

Change the password on the **Security** page; the Hub then deletes this file.

### 5. Connect hosts

Choose one method per host.

| Method | When to use it | What to do |
| --- | --- | --- |
| **Add node** | One host at a time | **Nodes → Add node**. Run the shown command on the host and paste the token when asked. The token is shown only once. |
| **Bulk registration** | Many hosts at once | **Nodes → Bulk registration** opens a 1-hour window. Every host runs the same command; each one gets its own token. |
| **Docker** | Hosts where you prefer containers | Create a node, then run the Agent image with Docker Compose, as shown below. |

The panel command looks like this; the installer reads the token interactively, so it never lands in shell history:

```sh
tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT \
  && curl -fsSL 'https://hub.example.com/install.sh' -o "$tmp" \
  && sudo sh "$tmp" --server 'https://hub.example.com' --interval 5
```

It detects systemd or OpenRC and glibc or musl by itself. The node appears online a few seconds later.

**Docker**: put [`deploy/agent/compose.yml`](deploy/agent/compose.yml) from the matching release tag in its own directory, and next to it an
`agent.env` file with mode 0600:

```dotenv
ROMI_SERVER=https://hub.example.com
ROMI_TOKEN=<node-token>
ROMI_INTERVAL=5
```

```sh
docker compose up -d
```

The container reads the host's metrics through read-only host views, runs as an unprivileged user and needs no Docker socket.

## Upgrade and backup

1. Download a backup from the **Data** page and keep it off the Hub host.
2. Verify and extract the new release, then run its installer with the same options as before:

   ```sh
   sudo sh romi-hub/deploy/hub/install.sh --site https://hub.example.com
   ```

3. To upgrade an Agent, run the panel command again with the node's token. Agents never update themselves.

Rolling back means reinstalling the old release and restoring the backup taken before the upgrade. Changing
the `current` symlink by hand does not work. Do not copy the live database files; use the backup on the **Data** page.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| 502 from the domain | `curl -fsS http://127.0.0.1:28080/healthz` on the Hub host |
| Panel opens but adding a node fails | Open the panel through the HTTPS domain; the proxy must keep `Host` and send `X-Forwarded-Proto` |
| Agent never connects | DNS, a public CA certificate, the token, and WebSocket upgrade in the proxy |
| Logs | `sudo journalctl -u romi-hub -n 100` · `sudo journalctl -u romi-agent -n 100` |

Uninstalling, Alpine/OpenRC details and the file layout are in [Deployment](docs/en/deployment.md).

## Documentation

| Topic | Document |
| --- | --- |
| Install, first sign-in, first host | [Quick start](docs/en/quick-start.md) |
| Nodes, checks, alerts, status page | [Guide](docs/en/guide.md) |
| Proxy, services, Docker, upgrade, uninstall | [Deployment](docs/en/deployment.md) |
| Every option, default and limit | [Configuration reference](docs/en/configuration.md) |
| Ports, logs, interfaces, CDN, many nodes | [Advanced configuration](docs/en/advanced.md) |
| Metrics, platforms and limits | [Requirements](docs/en/requirements.md) |
| Retention, backup and restore | [Storage](docs/en/storage.md) |
| Authentication and credentials | [Security](docs/en/security-baseline.md) |
| Everything else | [Documentation index](docs/en/README.md) |

## Development

Building needs Linux and a C/C++ compiler (DuckDB is compiled from source). Node.js, pnpm and Python versions are pinned in
`mise.toml` and Rust in `rust-toolchain.toml`; [mise](https://mise.jdx.dev/) installs them.

```sh
make setup        # locked frontend dependencies and Rust crates
make check-linux  # build, lint, unit tests, fmt, Clippy, Rust tests, script self-tests
make e2e          # desktop/mobile Chromium tests (first: pnpm exec playwright install --with-deps chromium)
```

`make dev-server`, `make dev-admin` and `make dev-web` listen on loopback ports 9911, 5173 and 5174.

| Directory | Responsibility |
| --- | --- |
| `server/` | Hub: auth, HTTP/WebSocket, DuckDB, alerts, Agent distribution |
| `agent/` | Linux collection, reconnection, TCP checks |
| `admin/` / `web/` | Admin panel / public status page |
| `shared/` / `styles/` | Shared contracts, formatting, visual rules |
| `deploy/` / `scripts/` / `e2e/` | Installers, build checks, release, browser tests |
| `docs/` | Product and engineering docs, also the VitePress site |

See the [engineering guide](docs/en/engineering.md) and [testing](docs/en/testing.md).

## Feedback and contributing

- Bugs and ideas: [GitHub Issues](https://github.com/DejavuMoe/romi/issues), using the templates.
- Security issues: report privately as described in [SECURITY.md](SECURITY.md).
- For code changes, open an issue first. UI changes go through a prototype review; see the [engineering guide](docs/en/engineering.md).

## License

romi is maintained by Dejavu Moe and released under the [MIT](LICENSE) license. Third-party components shipped in the
binaries and their licenses are listed in [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt), summarized in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
