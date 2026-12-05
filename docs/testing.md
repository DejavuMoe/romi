# 测试

本页是检查命令的唯一出处。命令在仓库根执行；Linux 检查在 Linux 上运行，浏览器测试需要 Playwright Chromium。

## 按改动选择

| 改动 | 检查 |
| --- | --- |
| 前端或 `shared/` | `make frontend check-frontends`，再运行受影响的 E2E：`make e2e-fast E2E='<spec>'` |
| 样式 | `make check-css-scale`，再运行受影响的 E2E |
| Hub | `make check-server`（fmt、Clippy、nextest）；只编译用 `make build-server` |
| Agent | `make check-agent` |
| 存储 | `make check-server`，覆盖事务、精度、并发、恢复失败和迁移场景 |
| Rust 依赖或 `deny.toml` | `cargo deny --manifest-path server/Cargo.toml check`（`agent/` 同理） |
| 安装器、版本或脚本 | `make check-scripts` |
| 发布工具、`deploy/` 或工作流 | `make check-release-scripts`（修改临时 Git 仓库，在 Windows 检出或 CI 中运行，不在 WSL 构建镜像中运行） |
| 文档 | `make check-docs` |
| 合并前的全面检查 | `make check-linux` |

`make check-linux` 构建两端页面，并行运行脚本、许可、前端与格式检查，再依次运行 Clippy 和 Rust 测试（`cargo nextest` 让每个测试在独立进程中并行运行，版本由 `mise.toml` 锁定）。它不需要 Git 元数据。`make check` 在它之后再运行 `make check-release-scripts`。

依赖变化后运行 `python3 scripts/third_party.py generate` 重新生成 `THIRD_PARTY_LICENSES.txt`，否则 `make check-licenses` 失败。Rust 依赖的安全公告、许可、禁用 crate（OpenSSL/native-tls）与来源由根目录 `deny.toml` 约束。

## 文档站

`make check-docs` 构建 VitePress 站点后运行 `scripts/check_docs_site.mjs`。默认检查：构建产物与标志字节一致、仓库内 Markdown（`AGENTS.md`、各 README、`docs/`）的相对链接都指向存在的文件、各翻译语言的页面集合、页面可访问、站内导航与渲染后的锚点、中文搜索、移动导航，以及桌面与手机宽度各一次横向溢出检查。

发布前用 `DOCS_FULL_SWEEP=1 pnpm docs:test`（或 `node scripts/check_docs_site.mjs --full`）对所有页面在明暗主题、320/390/768/1360px 下检查横向溢出。

## 浏览器和原生进程

首次在 Linux 安装锁定依赖和浏览器，然后运行：

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install --with-deps chromium
make e2e
make smoke
make live-capacity
```

`make e2e` 构建前端和调试版 Hub 后运行全部浏览器测试；已有精确产物可用 `ROMI_E2E_BIN_DIR=<目录> pnpm test:e2e`。
调试版 Hub 在运行时从磁盘读取两端页面，只改前端时 `make e2e-fast` 重新生成页面并复用已有的 Hub，不重新链接（首次先运行 `make build-server`）。
每条 E2E 使用独立 Hub、数据库和回环随机端口，不使用现有实例或生产凭据，因此各条测试并行运行：本地默认每个核一个 worker，CI 每个运行器一个 worker、把套件分成三片；`ROMI_E2E_WORKERS` 可改为个数或核数的百分比（`6`、`75%`）。
图表故障测试只拦截指定请求，其余请求仍走真实 Hub。Agent 上报与历史计算分别由 smoke 和 Rust 测试覆盖。
`make live-capacity` 用真实套接字检查实时连接的各类席位（数值见[架构](architecture.md)）以及关闭后席位回收；改动这些上限时本地先跑它。

本地只运行受影响的测试，完整套件由 CI 运行：

```sh
make e2e-fast E2E='e2e/admin.spec.mjs'    # 一个文件
make e2e-fast E2E='-g restore'            # 标题匹配的测试
make e2e-fast E2E='--project desktop'     # 只跑桌面视口
make e2e-fast E2E='--last-failed'         # 上一轮失败的测试
```

各界面对应的测试文件见[界面能力 · 源码与验证](ui/capabilities.md#源码与验证)。`e2e/steady.spec.mjs` 检查页面稳定：被按下的单选组和页签在之后每一帧都留在原位，加载期间非输入引起的布局偏移累计小于 0.01，测量函数在 `scripts/steady.cjs`。
桌面/移动 Chromium 模拟不等于真实 iOS/Safari、触摸硬件或读屏器验收。
真实 HTTPS 反向代理与 systemd 由 Release Rehearsal 验证，Agent 的 OpenRC 安装由 CI 的 OpenRC 任务验证，见[发布](release.md)；备份与恢复由 Rust 存储测试和 E2E 覆盖；跨版本升级没有自动演练。

### 失败时

输出到终端时每条测试一行；输出被重定向或由管道读取时每条测试一个字符，结尾只列出失败的测试，各带断言、调用位置、该测试的 Hub 日志（凭据已替换）和附件路径。
`test-results/` 下每条失败的测试有一个目录，包含页面快照 `error-context.md` 和失败时的截图（显示令牌的流程不截图）；`test-results/.last-run.json` 列出失败的测试，`--last-failed` 据此重跑。
`playwright-report/` 是同一结果的 HTML 报告。两个目录均不提交，截图和日志不得包含凭据、数据库或浏览器认证状态。
