# 进阶配置

本页按任务给出默认安装之外的常见调整。每个选项的取值范围见[配置参考](configuration.md)。

## 修改 Hub 端口

Hub 默认监听 `127.0.0.1:28080`。换端口时重新运行安装器，并把反向代理的上游改成同一个端口：

```sh
sudo sh romi-hub/deploy/hub/install.sh --site https://hub.example.com --port 28090
```

以后每次升级都要带上同一个 `--port`，否则恢复为 28080。

## 调整日志级别

日志由环境变量 `ROMI_LOG` 控制，默认 `romi_hub=info,tower_http=warn`。`hub.env` 和服务文件会被安装器重写，用 systemd 的 drop-in 保存这项设置：

```sh
sudo systemctl edit romi-hub
```

写入以下内容后保存，再执行 `sudo systemctl restart romi-hub`：

```ini
[Service]
Environment=ROMI_LOG=romi_hub=debug,tower_http=info
```

排查结束后删除这段配置并重启，恢复默认级别。

## 选择统计流量的接口

Agent 默认自动选择接口，并避免重复统计网桥、bond、隧道等虚拟接口。结果不符合预期时，在安装命令后追加 `--iface`：

| 写法 | 效果 |
| --- | --- |
| `--iface 'eth1'` | 只统计 `eth1` |
| `--iface 'eth0,eth1'` | 只统计这两个接口 |
| `--iface '-docker0'` | 在默认集合中排除 `docker0` |
| `--iface ''` | 恢复自动识别 |

设置保存在 `agent.env` 的 `ROMI_IFACE`，以后升级不带 `--iface` 时自动保留。Docker 部署在 `agent.env` 中加一行 `ROMI_IFACE=eth1`。

## 调整上报间隔

上报间隔是 3–60 秒的整数，默认 5 秒。安装时用 `--interval` 指定，Docker 部署修改 `agent.env` 的 `ROMI_INTERVAL` 后重建容器。

重新运行安装器而不带 `--interval` 时，间隔恢复为 5 秒。页面每 2 秒刷新一次，间隔越长，实时数值更新越慢，历史曲线不受影响。

## 无人值守安装 Agent

面板给出的命令会在终端询问令牌。脚本化部署有两种做法：

- **批量注册**：在「节点」页开启一小时的注册窗口，所有主机运行同一条带 `--register-key` 的命令，各自换取令牌。
- **从标准输入传令牌**：令牌不进入命令行和 shell 历史。

  ```sh
  printf '%s' "$ROMI_TOKEN" | sudo sh "$tmp" --server 'https://hub.example.com' --token-stdin
  ```

## 接入很多节点

- **反向代理连接数**：每个在线 Agent 在 Nginx 占用两个连接。`worker_processes` 与 `worker_connections` 的乘积要大于节点数的两倍加上浏览器连接，同时提高 `worker_rlimit_nofile`。
- **Hub 文件描述符**：服务文件已设置 `LimitNOFILE=65536`，无需调整。
- **内存**：建议从 1 GiB 起步，按历史规模和实测调整。数据库维护与删除节点时内存会临时升高，见[存储 · 维护](storage.md#维护)。
- **历史体积**：缩短分钟历史保留期可以减小数据库和备份，见下文。

容量的测量方法见[性能测试](bench.md)。

## 使用 CDN

CDN 不是必需项。使用 Cloudflare 等 CDN 时需要满足：

1. CDN 到源站使用 HTTPS，并保持 `Host` 不变。以 HTTP 回源时，添加和安装节点会被拒绝。
2. 开启 WebSocket。
3. 在 Nginx 用 realip 模块（`set_real_ip_from`、`real_ip_header`）还原访客地址，否则所有访客共用 CDN 边缘地址的限流配额。

细节见[部署 · 反向代理](deployment.md#反向代理-nginx)。

## 显示节点所在国家/地区

在「设置」页填写一个 Country 类型 MMDB 文件的 HTTPS 直链并更新。文件不超过 32 MiB，下载后在本地完成校验和查询，失败时保留旧文件。这个文件不在备份中，恢复后重新下载即可。

## 历史保留与数据库维护

| 目的 | 做法 |
| --- | --- |
| 保留更久或更短的明细 | 在「设置」页修改分钟历史保留天数（1–3650，默认 30） |
| 回收磁盘空间 | 在「数据」页执行一次维护 |
| 定期自动维护 | 在「数据」页把周期维护设为 7、30、90 或 180 天，默认关闭 |

小时历史固定保留 365 天。清理和维护都不会清零累计流量。备份压缩后超过 256 MiB 时无法在同一版本恢复，需要先缩短保留期或执行维护，见[存储 · 备份格式与限制](storage.md#备份格式与限制)。

## 在同一台主机上安装 Hub 和 Agent

Hub 与 Agent 各有独立的版本目录和服务，可以装在同一台主机上，各自升级互不影响。Hub 安装完成后，按普通节点的方式在面板添加节点并运行安装命令即可。

## 无法访问 GHCR 时使用 Docker

从发布资产下载 `romi-agent-vX.Y.Z-docker-<arch>.tar.gz` 并校验，然后导入镜像：

```sh
docker load --input romi-agent-vX.Y.Z-docker-x86_64.tar.gz
docker tag romi-agent:X.Y.Z ghcr.io/dejavumoe/romi-agent:X.Y.Z
```

之后照常使用 `compose.yml`，见[部署 · Agent Docker](deployment.md#agent-docker-linux-宿主机)。

## 数据库内存与线程

DuckDB 默认使用 512MB 内存预算和至多 8 个线程。原生安装器不提供修改这两项的选项，直接编辑服务文件的改动会在下次安装时被覆盖。默认值与行为见[存储 · 文件与启动](storage.md#文件与启动)。
