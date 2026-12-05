# v0.3.5

界面与维护版本：公开页地球改由 WebGL 绘制，状态带与节点详情按信息分量重新排布，加载与切换时页面不再移动；工具链与依赖整体更新。不改数据库 schema、备份格式和 Agent 协议；从 v0.3.4 升级只需替换 Hub，不需要迁移。本版 Agent 只有依赖更新，没有行为变化，可以不动；重新安装即与 Hub 同版本。

## 界面

- 公开页地球：浏览器提供 WebGL（WebGL 2，或带 blend min/max 与实例化的 WebGL 1，且为高精度、无重大性能警告）时，陆地点、经纬网和流线由 WebGL 绘制，再复制进原有的 2D 画布；标记、涟漪、标签与边缘仍用 Canvas 2D。没有 WebGL 或上下文丢失时照旧用 Canvas 2D 绘制。此前每帧把约 2,000 个陆地点与全部流线作为 2D 路径重绘，GPU 进程几乎占满帧预算，CPU 降速时只有 45–50 fps。减少动画时仍只画一帧静止画面。
- 状态带：地球左侧是在线数、按数量分段的状态条和四个状态筛选键（没有节点的状态不能按下），下方为可翻页的地区表；右侧是实时速率与近三分钟走势，以及今日、本期、累计三行流量表。两侧表格共用行与列，下载在前、上传在后。
- 节点详情：一个「实时读数」面板列出 CPU、内存、磁盘、Swap 四项占比，以及下载、上传、连接、进程四项近三分钟走势；系统、处理器与带宽信息按类别放在页头，账单与流量排成一行。
- Swap 从内存图中分出，单独成图并按自身容量计算；实时读数只计磁盘交换（不含 ZRAM）。未启用时实时读数显示「—」，资源历史不画 Swap 图。
- 加载占位就是真实的卡片与状态带，尺寸与数据到达后一致，加载期间页面不再移动。
- 切换卡片/列表、按状态筛选或切换历史页签时，内容至少保留一屏高度，按下的开关留在指针下，不再随页面回弹跳开（高窗口上此前可达 485px）；筛选后出现的计数占用空闲位置，不再挤窄搜索框。

## 依赖与工具链

- Rust 1.100.1、Node.js 26.14.0（当前 LTS）、Python 3.15.2；发布构建镜像随之换为 Rust 1.100.1，仍按架构摘要固定；GNU 构建仍以 Debian 12（glibc 2.36）为基线。
- 前端：pnpm 12.26.0、TypeScript 7.0.2、Playwright 1.65.2，React、Vite 等在原主版本内更新。
- Rust：reqwest 0.13、argon2 0.6、rand 0.10、sha2 0.11、maxminddb 0.33、tower-http 0.7（Hub）与 tokio-tungstenite 0.30（Agent），其余依赖更新到兼容的最新版本；DuckDB 仍固定为 1.20001.0（引擎 v2.0.1）。
- Hub 的出站 HTTPS（Telegram、Webhook 与 GeoLite 下载）仍是 rustls（ring）加内置的 Mozilla 根证书，不读取主机证书库，也不引入 aws-lc-rs 或 OpenSSL。
- 已保存的密码哈希在 argon2 0.6 下照常验证，不需要重设密码。
- 第三方许可清单随依赖重新生成。

## 开发

- CI 对 Hub 与 Agent 两份锁文件按 `deny.toml` 运行 cargo-deny（安全公告、禁用 crate、许可与来源），成为「Test and verify package」门禁的一部分：推送到 master 时（只改文档的除外）总是运行，PR 改动 Cargo 清单、锁文件或 `deny.toml` 时运行。每日的 Dependencies 工作流继续检查新公布的安全公告。
- 只改文档的提交只构建并检查文档站；发布工作流不再重复 CI 已对同一提交执行的脚本检查。
- 新增 CSS 刻度检查（`make check-css-scale`），字号、间距、圆角、动效与颜色令牌只在 `styles/theme.css` 定义。
- 删除不再使用的脚本，发布工具的自测合并为 `scripts/test_release_tools.py`；`scripts/version.py check` 不再要求验证记录，`docs/readiness.md` 只保留以往版本的历史。
- 文档按「一个事实一处说明」精简：进阶配置并入[部署 · 常见调整](https://github.com/DejavuMoe/romi/blob/v0.3.5/docs/deployment.md#常见调整)与[配置参考](https://github.com/DejavuMoe/romi/blob/v0.3.5/docs/configuration.md)；English、繁體中文和日本語只翻译运维与许可页面，并已与简体中文对齐。

发布资产的来源与完整性按[发布流程](https://github.com/DejavuMoe/romi/blob/v0.3.5/docs/release.md#验证入口)验证：先用 `gh attestation verify` 核对仓库与工作流身份，再校验 SHA-256。
