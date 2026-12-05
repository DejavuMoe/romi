# v0.3.6

界面交互、首页性能与存储架构全面升级版本：公开页地球改由单画布 WebGL 绘制并消除悬停误触，首页卡片、节点详情、移动端控件与管理后台整体重构，DuckDB 数据库升级至 schema 5 以移除历史表常驻内存索引并治理文件膨胀。备份格式仍为 3、Agent 协议未变；从 v0.3.5 升级只需替换 Hub（首次打开时自动在事务内从 schema 4 迁移至 schema 5，升级前建议先下载备份，迁移后不可直接回退给旧版 Hub）。本版 Agent 无行为变化，保持旧版亦可正常上报，重新安装即与 Hub 同版本。

## 界面与性能

- **单画布 WebGL 地球与大幅降载**：WebGL 模式下直接在单张画布完成地球本体、解析抗锯齿陆地点/流线、实例化标记/光晕与缓存标签图集绘制，零 2D 画布拷贝、移除三轮全画幅 FBO 混合与 8×8 超采样；平稳自转降至 20 fps（拖拽与点击跟手保持全刷），静止/离屏/减少动效时完全进入 0 绘制；同步优化进度条 `scaleX` 合成、`AnimatedNumber` 直写 DOM 与 `React.memo` 隔离更新。
- **仅点击地球与完整地区列表**：悬停地区或标记仅高亮并暂停桌面自转，不再劫持旋转或弹卡；仅显式点击国家/地区才选中并旋转地球，点击卡片内节点跳转；移动端禁用触摸拖拽地球（`touch-action: manipulation`）；移除 `1 / 3` 地区翻页，8 个以内地区直接展示，超过后内联展开。
- **首页与节点详情重构**：删除公开页下方工具栏重复搜索框，保留顶栏全局搜索（`/` / `⌘K`）；状态带去重在线数，异常状态仅在数量大于 0 时显示筛选胶囊；节点卡片改用 3 栏水平 KPI 仪表布局并去除每卡 CPU 折线与波纹；节点详情改用画布直排标题头（移除迷你地球）、4 宫格遥测 Bento、单行连接/进程摘要、3 等分账单卡与折叠接入信息；移动端历史区拆为两行，时间范围改用 `Select` 下拉搭配 44×44 图标视图切换，根治挤压与文字溢出。
- **后台精简与统一色彩层级**：后台节点列表移除 `负载` 列、`详情` 按钮与 `/admin/node/{id}` 页面（旧路径自动跳回 `/admin/nodes` 并打开节点检查器，详情统一跳转公开 `/node/{id}`）；统一 `L0 (--bg 含侧栏) → L1 (--surface + --shadow-card) → L2 (--surface-raised)` 浅/深色表面层级，消除侧栏纯白卡片割裂感。

## 存储与服务端

- **DuckDB schema 5 迁移**：移除 `metric`、`ping_record`、`metric_hour`、`ping_hour` 四张历史表的 `PRIMARY KEY`（消除常驻内存的巨型 ART 索引及临时提高内存上限/重开库的权宜逻辑），小时整数和由 `DECIMAL(38,0)` 改为饱和 `BIGINT`；历史去重由唯一 writer 维护，恢复时以可落盘 `GROUP BY` 校验唯一性。
- **写入、内存与查询优化**：Agent 单次上报合并为单个 writer 任务、`last_seen` 按分钟与断线节流、新增内存 `settings`/`sessions` 缓存；release 构建中 `libduckdb-sys` 单独启用 `opt-level = 3`；Linux glibc 限制 malloc arena 为 2 并在清理/压缩/恢复后执行 `malloc_trim`；例行清理删除行后立即 `CHECKPOINT`；`async_threads` 封顶为 2；reader 超时改用单一共享 watchdog 线程；修复 `visible_nodes` O(N²) 查找。

## 清理与验证

- 移除管理后台未使用的 `lucide-react`、`radix-ui` 依赖并重新生成第三方许可清单；删除历史 `docs/readiness.md` 与失效多语言键；同步更新 `docs/storage.md`（含 `en`/`zh-TW`/`ja` 译文）、`docs/ui/capabilities.md` 与 `docs/product/constraints.md`；增强 `scripts/check_css_scale.mjs` 规则并精简/补齐 E2E 回归覆盖。

发布资产的来源与完整性按[发布流程](https://github.com/DejavuMoe/romi/blob/v0.3.6/docs/release.md#验证入口)验证：先用 `gh attestation verify` 核对仓库与工作流身份，再校验 SHA-256。
