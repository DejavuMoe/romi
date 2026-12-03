# 界面原型

生产代码和接口是功能依据；原型用于界面和交互对照。v16 起，评审状态和批准依据记录在 `design-review.json` 中；v15 及更早版本的状态是 `_d_meta.json` 中的历史记录。

| 版本 | 状态 | 入口 |
| --- | --- | --- |
| [v16 恢复验证与注册命名](revision-v16/README.md) | 已批准并实施；以 v15 为底，只改恢复备份对话框（增加当前密码）和批量注册说明 | [管理端](revision-v16/index.html) |
| [v15 晨昏](revision-v15/README.md) | 已批准并全部实施，现行规格；状态页、节点详情与整个管理后台均按此实现，恢复备份与批量注册对话框以 v16 为准 | [管理端](revision-v15/index.html)、[公开页](revision-v15/public.html)、[设计规范](revision-v15/system.html) |
| [v14 视觉收敛](revision-v14/README.md) | 已被 v15 取代，生产页面不再使用其布局 | [管理端](revision-v14/index.html)、[公开页](revision-v14/public.html)、[设计规范](revision-v14/system.html) |
| [v12](revision-v12/README.md) | 已被 v14 取代 | [管理端](revision-v12/index.html)、[公开页](revision-v12/public.html) |

- [评审记录](design-review.json)
- [表面/源码契约](ui-contract.json)
- [文案清单](content-inventory.json)
- [来源角色](design-sources.json)

在仓库根运行 `node designs/preview.mjs 4311`，然后访问 `http://127.0.0.1:4311/romi-next/<版本>/index.html`。
v12 与 v14 的原型登录只检查账号和密码非空；v15 的登录账号见其 README。所有节点、地址和操作反馈都是合成数据，不连接生产 API。
`vendor/` 保留本地预览依赖与许可证（来源和校验值见 `vendor/provenance.json`），`fixtures/` 是非生产样本。原型资源不参与 Hub 构建。

下一次 UI 变更创建新版本，独立审阅和批准，再修改生产代码。
