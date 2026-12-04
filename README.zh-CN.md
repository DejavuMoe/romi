# romi

<img src="docs/public/logo.svg" alt="romi 标志" width="56" height="56">

[![CI](https://github.com/DejavuMoe/romi/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/DejavuMoe/romi/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[English](README.md) · **简体中文** · [繁體中文](README.zh-TW.md) · [日本語](README.ja.md)

自托管的 Linux 主机监测。一个 Hub 汇集多台主机的 CPU、负载、RAM/ZRAM/Swap、磁盘、网络、连接与进程，
保存分钟与小时历史，执行 TCP 监测，并通过 Telegram 或 Webhook 发送通知。

- **Hub**：Rust 单文件二进制，内嵌 DuckDB、管理后台和公开状态页，不依赖外部数据库。
- **Agent**：每台主机一个，只采集和探测，不执行远程命令；从你的 Hub 按精确版本安装。
- **平台**：Linux x86_64 / ARM64。

## 工作方式

```mermaid
flowchart LR
    Browser["浏览器<br/>/admin/ 与状态页"] -->|HTTPS| Proxy["反向代理<br/>Nginx / Caddy"]
    Proxy -->|"127.0.0.1:28080"| Hub["romi Hub<br/>+ DuckDB"]
    A1["romi Agent<br/>（systemd）"] -->|"WSS，仅出站"| Proxy
    A2["romi Agent<br/>（OpenRC / Alpine）"] -->|"WSS，仅出站"| Proxy
    A3["romi Agent<br/>（Docker）"] -->|"WSS，仅出站"| Proxy
    Hub -->|通知| Notify["Telegram / Webhook"]
```

- Hub 只监听回环地址，由反向代理在前面终止 HTTPS。
- 连接由 Agent 主动发起，被监测主机不需要开放入站端口。
- Agent 只信任公共 CA，Hub 域名需要公共 CA 签发的证书（例如 Let's Encrypt）。

## 环境要求

| 组件 | 要求 |
| --- | --- |
| Hub | x86_64 或 ARM64 Linux，使用 **systemd**，**glibc 2.36+**（Debian 12+、Ubuntu 24.04+），建议从 1 GiB 内存起步。不支持 Alpine/musl 或 OpenRC。 |
| 域名 | 解析到 Hub 主机的域名，并使用公共 CA 证书。添加节点需要 HTTPS 域名，IP 或 `localhost` 会被拒绝。 |
| 反向代理 | Nginx、Caddy 等：保留 `Host`，传递 `X-Forwarded-Proto` / `X-Forwarded-For`，支持 WebSocket，允许至少 8 MiB 的请求体。 |
| Agent | 使用 systemd 或 OpenRC 的 Linux x86_64 / ARM64（Debian、Ubuntu、Alpine 等），或 Docker。glibc 较旧的主机自动安装静态 musl 构建。 |
| 工具 | `curl`、`sha256sum`；验证发布来源需要 [GitHub CLI](https://cli.github.com/)。 |

## 部署

```mermaid
flowchart TD
    S1["1. 下载并验证 Hub 发布包"] --> S2["2. 运行 Hub 安装器"]
    S2 --> S3["3. 配置 HTTPS 反向代理"]
    S3 --> S4["4. 登录 /admin/ 并修改密码"]
    S4 --> S5{"5. 接入主机"}
    S5 --> M1["单台：添加节点<br/>安装命令 + 令牌"]
    S5 --> M2["多台：批量注册<br/>一个密钥，一小时窗口"]
    S5 --> M3["Docker：compose.yml<br/>+ agent.env"]
```

### 1. 下载并验证 Hub

在 [Releases](https://github.com/DejavuMoe/romi/releases) 选择版本，把 `vX.Y.Z` 换成实际版本；ARM64 把
`x86_64-unknown-linux-gnu` 换成 `aarch64-unknown-linux-gnu`：

```sh
gh release download vX.Y.Z --repo DejavuMoe/romi \
  --pattern 'romi-hub-vX.Y.Z-x86_64-unknown-linux-gnu.tar.gz' \
  --pattern 'SHA256SUMS-x86_64-unknown-linux-gnu'
gh attestation verify romi-hub-vX.Y.Z-x86_64-unknown-linux-gnu.tar.gz --repo DejavuMoe/romi
sha256sum --check --ignore-missing SHA256SUMS-x86_64-unknown-linux-gnu
```

### 2. 安装 Hub

```sh
mkdir romi-hub
tar -xzf romi-hub-vX.Y.Z-x86_64-unknown-linux-gnu.tar.gz -C romi-hub
sudo sh romi-hub/deploy/hub/install.sh --site https://hub.example.com
```

- `--site` 是用户访问面板的地址：`https://` 加域名，不带路径。
- Hub 监听 `127.0.0.1:28080`，可用 `--port` 修改。
- 安装器创建 `romi` 服务账号和 `romi-hub` systemd 服务，等 `/healthz` 返回健康后才结束。

### 3. 配置 HTTPS

把域名代理到 `127.0.0.1:28080`。Nginx：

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

或者用 Caddy，它默认申请证书并设置这些请求头：

```caddyfile
hub.example.com {
    reverse_proxy 127.0.0.1:28080
}
```

不要把 28080 端口暴露到公网。CDN 和大量节点的配置见[部署 · 反向代理](docs/deployment.md#反向代理-nginx)。

### 4. 登录

打开 `https://hub.example.com/admin/`，账号为 `admin`，首次密码在 Hub 主机上读取：

```sh
sudo cat /var/lib/romi/bootstrap-password
```

在「安全」页修改密码后，Hub 会删除这个文件。

### 5. 接入主机

每台主机任选一种方式。

| 方式 | 适用场景 | 操作 |
| --- | --- | --- |
| **添加节点** | 逐台接入 | 「节点 → 添加节点」，在主机上运行弹出的命令，按提示粘贴令牌。令牌只显示一次。 |
| **批量注册** | 一次接入多台 | 「节点 → 批量注册」开启一小时窗口，所有主机运行同一条命令，各自换取独立令牌。 |
| **Docker** | 习惯用容器的主机 | 先创建节点，再用 Docker Compose 运行 Agent 镜像，见下文。 |

面板给出的命令形如下面这样；安装器交互式读取令牌，不会留在 shell 历史里：

```sh
tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT \
  && curl -fsSL 'https://hub.example.com/install.sh' -o "$tmp" \
  && sudo sh "$tmp" --server 'https://hub.example.com' --interval 5
```

安装器自动识别 systemd 或 OpenRC、glibc 或 musl。几秒后节点显示为在线。

**Docker**：把对应发布标签下的 [`deploy/agent/compose.yml`](deploy/agent/compose.yml) 放进一个专用目录，在同目录创建权限为 0600 的
`agent.env`：

```dotenv
ROMI_SERVER=https://hub.example.com
ROMI_TOKEN=<节点令牌>
ROMI_INTERVAL=5
```

```sh
docker compose up -d
```

容器通过只读的宿主视图读取宿主机指标，以非特权用户运行，不需要 Docker socket。

## 升级与备份

1. 在「数据」页下载一份备份，保存在 Hub 主机以外。
2. 验证并解压新版本，用与之前相同的参数运行它的安装器：

   ```sh
   sudo sh romi-hub/deploy/hub/install.sh --site https://hub.example.com
   ```

3. 升级 Agent 时，带上该节点的令牌重新运行面板命令。Agent 不会自动更新。

回退方式是重新安装旧版本，再恢复升级前的备份；手动修改 `current` 链接无效。不要直接复制运行中的数据库文件，请使用「数据」页的备份。

## 故障排查

| 现象 | 检查 |
| --- | --- |
| 域名返回 502 | 在 Hub 主机执行 `curl -fsS http://127.0.0.1:28080/healthz` |
| 面板能打开，但无法添加节点 | 通过 HTTPS 域名访问面板；代理必须保留 `Host` 并传递 `X-Forwarded-Proto` |
| Agent 一直未连接 | 域名解析、公共 CA 证书、令牌、代理的 WebSocket 升级 |
| 日志 | `sudo journalctl -u romi-hub -n 100` · `sudo journalctl -u romi-agent -n 100` |

卸载、Alpine/OpenRC 细节和文件布局见[部署](docs/deployment.md)。

## 文档

| 主题 | 文档 |
| --- | --- |
| 安装、首次登录、接入第一台主机 | [快速开始](docs/quick-start.md) |
| 节点、监测、通知、状态页 | [日常使用](docs/guide.md) |
| 代理、服务、Docker、升级、卸载 | [部署与升级](docs/deployment.md) |
| 全部选项、默认值与上限 | [配置参考](docs/configuration.md) |
| 端口、日志、接口、CDN、大量节点 | [进阶配置](docs/advanced.md) |
| 指标、平台与限制 | [功能范围](docs/requirements.md) |
| 历史保留、备份与恢复 | [存储](docs/storage.md) |
| 身份验证与凭据 | [安全](docs/security-baseline.md) |
| 全部文档 | [文档导航](docs/README.md) |

## 开发

构建需要 Linux 与 C/C++ 编译器（DuckDB 从源码编译）。Node.js、pnpm、Python 的版本固定在 `mise.toml`，Rust 固定在
`rust-toolchain.toml`，可用 [mise](https://mise.jdx.dev/) 安装。

```sh
make setup        # 安装锁定的前端依赖并获取 Rust 依赖
make check-linux  # 构建、lint、单元测试、fmt、Clippy、Rust 测试与脚本自测
make e2e          # 桌面/移动 Chromium 端到端测试（先运行 pnpm exec playwright install --with-deps chromium）
```

`make dev-server`、`make dev-admin`、`make dev-web` 分别监听回环的 9911、5173、5174 端口。

| 目录 | 责任 |
| --- | --- |
| `server/` | Hub：权限、HTTP/WebSocket、DuckDB、通知与 Agent 分发 |
| `agent/` | Linux 采集、连接恢复与 TCP 监测 |
| `admin/` / `web/` | 管理后台 / 公开状态页 |
| `shared/` / `styles/` | 共享契约、格式化与视觉规则 |
| `deploy/` / `scripts/` / `e2e/` | 安装器、构建检查、发布与浏览器测试 |
| `docs/` | 产品与工程文档，也是 VitePress 文档站 |

见[开发指南](docs/engineering.md)和[测试](docs/testing.md)。

## 反馈与贡献

- 问题与建议：[GitHub Issues](https://github.com/DejavuMoe/romi/issues)，请使用对应模板。
- 安全漏洞：按 [SECURITY.md](SECURITY.md) 私密报告。
- 代码改动请先开 Issue；界面改动需要先经过原型确认，见[开发指南](docs/engineering.md)。

## 许可

romi 由 Dejavu Moe 维护，以 [MIT](LICENSE) 协议发布。二进制中包含的第三方组件及其许可见
[THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt)，概览见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
