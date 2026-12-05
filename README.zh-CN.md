# romi

<img src="docs/public/logo.svg" alt="romi 标志" width="56" height="56">

[![CI](https://github.com/DejavuMoe/romi/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/DejavuMoe/romi/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[English](README.md) · **简体中文** · [繁體中文](README.zh-TW.md) · [日本語](README.ja.md)

自托管的 Linux 主机监测。一个 Hub 汇集多台主机的 CPU、负载、RAM/ZRAM/Swap、磁盘、网络、连接与进程，
保存分钟与小时历史，执行 TCP 监测，并通过 Telegram 或 Webhook 发送通知。

- **Hub**：Rust 单文件二进制，内嵌 DuckDB、管理后台和公开状态页，不依赖外部数据库。
- **Agent**：每台主机一个，只采集和探测，不执行远程命令；从你的 Hub 按精确版本安装。
- **状态页**：默认关闭；匿名访客看不到 IP、主机名、备注和凭据。
- **平台**：Linux x86_64 / ARM64。Hub 需要 glibc 2.36+ 与 systemd，并由 HTTPS 反向代理接入；Agent 支持 systemd、OpenRC（Alpine）或 Docker。

## 界面预览

![状态页总览](docs/public/screenshots/overview.webp)

| 卡片视图 | 列表视图 |
| --- | --- |
| ![节点卡片视图](docs/public/screenshots/nodes-cards.webp) | ![节点列表视图](docs/public/screenshots/nodes-list.webp) |

| 节点详情 | 世界地图 |
| --- | --- |
| ![节点详情与历史图表](docs/public/screenshots/node-detail.webp) | ![底部世界地图与节点分布](docs/public/screenshots/world-map.webp) |

## 安装

在 [Releases](https://github.com/DejavuMoe/romi/releases) 下载对应 CPU 的 Hub 归档并校验，然后运行随包的安装器：

```sh
sudo sh romi-hub/deploy/hub/install.sh --site https://hub.example.com
```

校验、HTTPS 代理、首次登录和接入第一台主机见[快速开始](docs/quick-start.md)。

## 文档

| 主题 | 文档 |
| --- | --- |
| 节点、监测、通知与状态页 | [日常使用](docs/guide.md) |
| 代理、服务、Docker、常见调整、升级与卸载 | [部署与升级](docs/deployment.md) |
| 全部选项、默认值与上限 | [配置参考](docs/configuration.md) |
| 历史保留、备份、恢复与维护 | [存储](docs/storage.md) |
| 认证、匿名访问与凭据 | [安全](docs/security-baseline.md) |
| 开发、测试、架构与发布 | [文档索引](docs/README.md) |

## 开发与反馈

开发环境与提交约定见[开发指南](docs/engineering.md)，检查命令见[测试](docs/testing.md)。
问题与建议请提交 [GitHub Issues](https://github.com/DejavuMoe/romi/issues)，安全问题按 [SECURITY.md](SECURITY.md) 私下报告。

## 许可

romi 由 Dejavu Moe 维护，以 [MIT](LICENSE) 许可发布。二进制包含的第三方组件及其许可列在
[THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt)，摘要见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
