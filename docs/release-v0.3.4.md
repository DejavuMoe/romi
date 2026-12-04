# v0.3.4

修复版本：Agent 在 CDN 后不再被当作机器人拦下，公开页地球不再停画，节点检查器保存后立即离开不再误问未保存的修改。不改数据库 schema、备份格式和 Agent 协议；从 v0.3.3 升级只需替换 Hub 与 Agent，不需要迁移。

## Agent

- WebSocket 握手（含每次重连）带上 `User-Agent: romi-agent/<版本>`。此前握手没有 User-Agent，开启了机器人规则的 CDN 会返回 Agent 无法通过的质询，令牌正确也得到 403。这一修复需要升级 Agent 才生效。

## 界面

- 公开页地球：推送到达的时间晚于正在绘制的那一帧时，脉冲环的半径算成负数，画布报错，地球停画到下一次推送。现在不会再出现。
- 节点检查器：保存成功的同一刻按 Esc 或点击关闭，不再弹出「放弃未保存的修改？」——那些修改刚刚已经保存。

## 开发

- 调试构建按发布方式编译 DuckDB 与 argon2，浏览器测试默认每个 CPU 核一个 worker，`make e2e E2E='<参数>'` 只跑一部分；见[测试](https://github.com/DejavuMoe/romi/blob/v0.3.4/docs/testing.md)。发布二进制不受影响。

执行过的检查和未覆盖范围见[验证记录](https://github.com/DejavuMoe/romi/blob/v0.3.4/docs/readiness.md)。
