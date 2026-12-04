# v0.3.2

维护版本：界面和功能不变，清理前端构建依赖并整理 Hub 源码。不改 Hub 接口、Agent 协议、数据库和备份格式；从 v0.3.1 升级只需替换 Hub，不需要迁移，Agent 可以不动。

## 变化

- 两个前端不再使用 Tailwind：样式全部来自 `styles/` 下的手写规则，元素重置改为 `styles/reset.css`。后台样式表由 140 KB 减到 97 KB，脚本由 488 KB 减到 454 KB；公开页样式表由 71.5 KB 减到 67.7 KB。
- 移除后台不再渲染的早期组件及其依赖（`sonner`、`class-variance-authority`、`clsx`、`tailwind-merge`、`tw-animate-css`）。随包的 `THIRD_PARTY_LICENSES.txt` 不再列出此前被算作前端依赖的构建工具。
- Hub 自身代码不再使用 `chrono`，日期、月份运算与本地时间改由 `server/src/clock.rs` 提供。DuckDB 的 arrow 组件仍链接 `chrono`。
- Hub 的接口与存储代码按领域拆分为多个模块，行为不变。

## 需要留意

- 样式表不再为 `color-mix()` 生成回退色。Chrome 111、Safari 16.2、Firefox 113 之前的浏览器会缺少部分描边与底色；这些浏览器此前已不支持界面使用的 `popover`。
- 系统时钟早于 1970 年时 Hub 不再因此退出，按 0 处理。`TZ` 未设置且没有 `/etc/localtime` 时按 UTC 计算本地日期。

执行过的检查和未覆盖范围见[验证记录](https://github.com/DejavuMoe/romi/blob/v0.3.2/docs/readiness.md)。
