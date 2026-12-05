# 文档

第一次使用从[快速开始](quick-start.md)安装 Hub 和 Agent，之后按[日常使用](guide.md)配置公开页、监测与通知。

| 使用与运维 | 开发与维护 |
| --- | --- |
| [快速开始](quick-start.md)：安装 Hub、登录、接入第一台主机 | [开发指南](engineering.md)：环境、本地运行与提交约定 |
| [日常使用](guide.md)：节点、流量、历史、监测、通知与状态页 | [测试](testing.md)：按改动选择检查命令 |
| [部署与升级](deployment.md)：安装、HTTPS 代理、服务、Docker、常见调整、升级与排障 | [运行架构](architecture.md)：模块、数据流、并发与上限 |
| [配置参考](configuration.md)：选项、默认值、范围与固定上限 | [界面能力](ui/capabilities.md) · [界面约束](product/constraints.md)：交互、不变量与对应测试 |
| [存储、备份与恢复](storage.md)：保留、引擎参数、备份、恢复与维护 | [性能测试](bench.md)：负载与容量测量 |
| [安全](security-baseline.md)：认证、匿名访问、凭据与传输 | [发布流程](release.md)：工件、门禁与验证 |
| [功能范围](requirements.md) · [节点、流量与告警](domain.md) | [验证记录](readiness.md)：以往版本的本地检查（历史） |
| [许可与标志](legal.md) | |

## 事实归属

一个事实只在下表的文档中详细说明，其他页面链接过去。

| 事实 | 文档 |
| --- | --- |
| 支持的功能、平台与非目标 | [功能范围](requirements.md) |
| 在线状态、账期、累计量、探测解读与告警规则 | [节点、流量与告警](domain.md) |
| 安装步骤、文件布局、服务、反向代理、升级、卸载 | [部署与升级](deployment.md) |
| 选项、默认值与可设置范围（包括 Agent 上报间隔） | [配置参考](configuration.md) |
| 历史保留、引擎参数、备份格式、恢复与维护 | [存储](storage.md) |
| 认证、匿名可见字段、凭据与传输信任 | [安全](security-baseline.md) |
| 模块、数据流、并发与固定上限 | [运行架构](architecture.md) |
| 界面行为与不变量 | [界面能力](ui/capabilities.md)、[界面约束](product/constraints.md) |
| 设计令牌与刻度 | `styles/theme.css`、`scripts/check_css_scale.mjs` |
| 检查命令 | [测试](testing.md) |
| 发布工件与门禁 | [发布流程](release.md) |

本目录的简体中文页面是权威来源。English、繁體中文和日本語只翻译运维与许可页面，见 [`en/`](en/README.md)、[`zh-TW/`](zh-TW/README.md) 和 [`ja/`](ja/README.md)，常规修改在发布时批量同步。

本目录也是 VitePress 站点的内容源。在仓库根运行 `pnpm docs:dev`，打开 `http://127.0.0.1:4312/`；修改后运行 `make check-docs`。
