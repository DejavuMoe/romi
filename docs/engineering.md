# 开发指南

romi 的 Hub 和 Agent 使用 Rust，管理后台与公开页使用 React。模块与数据流见[运行架构](architecture.md)，检查命令以[测试](testing.md)为准。

## 准备环境

Linux 构建需要 C/C++ 编译器，DuckDB 从源码静态编译。Node.js、pnpm 和 Python 版本见 `mise.toml`，Rust 版本见 `rust-toolchain.toml`。

安装对应工具链后，在仓库根运行：

```sh
make setup
make check-linux
```

`make setup` 安装锁定的前端依赖并获取 Rust 依赖。首次构建 DuckDB 耗时较长；后续构建可复用产物。

## 本地运行

```sh
make dev         # 同时启动下面三个，Ctrl+C 一起退出
make dev-server  # Hub：http://127.0.0.1:9911
make dev-admin   # 后台：http://127.0.0.1:5173/admin/
make dev-web     # 公开页：http://127.0.0.1:5174
```

开发 Hub 首次启动时会打印初始管理员密码。两端开发服务器把 API 请求代理给 Hub。
创建节点和注册分发仍需要 HTTPS 域名入口；完整安装流程见[部署](deployment.md)，浏览器测试使用独立实例。

## 界面改动

直接修改生产代码，用 Vite 热更新查看效果。设计令牌只在 `styles/theme.css` 定义，界面不变量见[界面约束](product/constraints.md)。提交前运行 `make frontend check-frontends check-css-scale` 和受影响的浏览器测试（`make e2e-fast E2E='<spec>'`），PR 附改动前后的截图。

## 文档

一个事实只在一个文档详细说明，其他页面链接过去；归属见 `docs/README.md` 的事实归属表。事实变化时修改拥有它的文档并删除过时的说法，不追加状态叙述。

`docs/` 根目录的简体中文页面是权威来源。English、繁體中文和日本語只翻译运维与许可页面（`docs/en/`、`docs/zh-TW/`、`docs/ja/`），常规修改在发布时批量同步；安装、安全或数据丢失相关的错误立即修正所有已发布的语言。按版本记录的文档（`release-v*.md`、`readiness.md`）只有简体中文。在仓库根运行 `pnpm docs:dev` 在 `http://127.0.0.1:4312/` 预览。

## 提交改动

提交使用 Conventional Commits（`type(scope): subject`），例如 `fix(agent): handle missing network counters`。每次提交围绕一个问题，说明执行过的检查和未覆盖的范围。

默认分支是 `master`。PR 描述应说明修改前后的行为、复现或验证方法；截图、日志和测试数据不得包含凭据。发布版本前按[发布流程](release.md)核对候选与工件。
