# 测试

按改动范围选择下面的检查。命令在仓库根执行，浏览器测试需要 Playwright Chromium。

## Linux 检查

在 Linux 上安装锁定依赖并运行完整检查：

```sh
make setup && make check-linux
```

`make check-linux` 包含两端构建、lint/单测、Rust fmt/Clippy/测试（`cargo nextest` 让每个测试在独立进程中并行运行，版本由 `mise.toml` 锁定）、安装器和演练驱动离线检查，
以及版本同步（含[验收状态](readiness.md)中当前版本的小节）与第三方许可清单核对。
依赖变化后运行 `python3 scripts/third_party.py generate` 重新生成 `THIRD_PARTY_LICENSES.txt`，否则 `make check-licenses` 失败。
Rust 依赖的安全公告、许可、禁用 crate（OpenSSL/native-tls）与来源由根目录 `deny.toml` 约束，
本地用 `cargo deny --manifest-path server/Cargo.toml check`（`agent/` 同理）核对；Dependencies 工作流在改动 Rust 依赖或 `deny.toml` 的 PR 与 master 推送上、以及每日定时运行它，不属于必需检查和发布门禁。
它不需要 Git 元数据。`make check` 还运行修改临时 Git 仓库的发布检查（`make check-release-scripts`），需要完整 Git 检出或一次性 CI 环境。
`documentation_audit.py check` 用 `git ls-files` 检查 `docs/`、根 README 及其译本（`README.zh-CN.md`、`README.zh-TW.md`、`README.ja.md`）与 AGENTS、组件 README、`THIRD_PARTY_NOTICES.md` 与设计 README 的本地链接，
也需在带 Git 元数据的检出中运行：

```sh
python3 scripts/release.py check
python3 scripts/test_release_matrix.py
python3 scripts/rehearse_release.py check
python3 scripts/package.py check
python3 scripts/documentation_audit.py check
```

只改前端时运行 `make frontend check-frontends`；Rust 局部修改运行对应 Cargo 测试，按影响扩展到集成检查。
文档站改动运行 `make check-docs`；它检查生成页面、站内链接与锚点、标志资源、中文搜索、移动导航，各语言页面集合是否一致，以及所有页面在明暗主题、320/390/768/1360px 下的横向溢出。

## 浏览器和原生进程

首次在 Linux 安装锁定依赖和浏览器，然后运行：

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install --with-deps chromium
make e2e
make smoke
make live-capacity
```

`make e2e` 构建 Hub 后启动临时服务；已有精确产物可用 `ROMI_E2E_BIN_DIR=<目录> pnpm test:e2e`。
Hub 构建要求已生成的前端页面，直接调用 Cargo 前先运行 `make frontend`。
每条 E2E 使用独立 Hub、数据库和回环随机端口；不使用现有实例或生产凭据。
因此各条测试并行运行：本地默认每个核一个 worker，CI 每个运行器一个 worker、把套件分成三片；`ROMI_E2E_WORKERS` 可改为个数或核数的百分比（`6`、`75%`）。
图表故障测试只拦截指定请求，其余请求仍走真实 Hub。Agent 上报与历史计算分别由 smoke 和 Rust 测试覆盖。
`make live-capacity` 用真实套接字检查实时连接的各类席位（数值见[架构](architecture.md)）以及关闭后席位回收；CI 对发布构建的 x86_64 GNU 二进制运行同一脚本，改动这些上限时本地先跑它。

重点包括会话、匿名隔离、保存/刷新、错误恢复、详情导航、资源缺样、复制、默认视图和移动导航。
`e2e/steady.spec.mjs` 检查页面稳定：逐个按下单选组和页签，被按下的控件在之后每一帧都留在原位；页面加载期间不发生非输入引起的布局偏移（累计小于 0.01）。测量函数在 `scripts/steady.cjs`，原型检查用同一组函数。
桌面/移动 Chromium 模拟不等于真实 iOS/Safari、触摸硬件或读屏器验收。
真实 HTTPS 反向代理与 systemd 由 Release Rehearsal 验证，Agent 的 OpenRC 安装由 CI 的 OpenRC 任务对 GNU Hub 验证，见[发布](release.md)；
备份与恢复由 Rust 存储测试和 E2E 覆盖；跨版本升级没有自动演练。

### 只跑一部分

`make e2e` 把 `E2E` 的内容交给 Playwright，一条命令完成构建并运行选中的测试：

```sh
make e2e E2E='e2e/admin.spec.mjs'    # 一个文件
make e2e E2E='-g restore'            # 标题匹配的测试
make e2e E2E='--project desktop'     # 只跑桌面视口
make e2e E2E='--last-failed'         # 上一轮失败的测试
```

调试构建的 Hub 在运行时从磁盘读取两端页面，发布构建把页面嵌入二进制。只改前端时重新生成页面即可，已有的调试版 Hub 不必重新构建：`make frontend && pnpm test:e2e <参数>`。
提交前运行不带 `E2E` 的完整套件。

### 失败时

输出到终端时每条测试一行；输出被重定向或由管道读取时每条测试一个字符，结尾只列出失败的测试，各带断言、调用位置、该测试的 Hub 日志（凭据已替换）和附件路径。
`test-results/` 下每条失败的测试有一个目录，包含页面快照 `error-context.md` 和失败时的截图（显示令牌的流程不截图）；`test-results/.last-run.json` 列出失败的测试，`--last-failed` 据此重跑。
`playwright-report/` 是同一结果的 HTML 报告。两个目录均不提交，截图和日志不得包含凭据、数据库或浏览器认证状态。

原型与生产分开检查：`make check-prototype` 在浏览器中检查 `designs/romi-next` 的原型，不需要 Hub；`ONLY=<检查编号>`、`MATCH=<状态>` 只跑一部分。它同样并行并一次列出所有失败，各项检查见 `designs/romi-next/README.md`。
