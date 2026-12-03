# 界面原型

生产代码和接口是功能依据；本目录的原型是界面和交互的规格。原型只有一份，就地修改，历史在 Git 中；评审状态和批准依据记录在 `design-review.json`，原型与生产文件的对应关系记录在 `ui-contract.json`。

| 入口 | 内容 |
| --- | --- |
| [index.html](index.html) | 管理后台：登录、节点、监测、通知、数据、安全和设置 |
| [public.html](public.html) | 公开状态页与节点详情 |
| [system.html](system.html) | 设计规范：设计变量、组件及其状态 |

- [评审记录](design-review.json)、[表面/源码契约](ui-contract.json)、[文案清单](content-inventory.json)、[来源角色](design-sources.json)
- `vendor/` 是本地预览依赖与许可证（来源和校验值见 `vendor/provenance.json`），`fixtures/` 是非生产样本。原型资源不参与 Hub 构建。

在仓库根运行 `node designs/preview.mjs 4311`，然后访问 `http://127.0.0.1:4311/romi-next/index.html`。

界面变更先改这份原型，评审批准并单独提交后，再修改生产代码。

原型登录用 `admin` / `romi-prototype`，安全页和恢复对话框的「当前密码」也是 `romi-prototype`。恢复对话框连续 4 次密码错误后，之后每次都显示「尝试次数过多」，刷新页面复位。连续 4 次登录失败后原型拒绝登录，用于演示；Hub 按来源地址允许 5 次失败，之后锁定 15 分钟。所有节点、地址、令牌和反馈都是合成数据，不连接生产 API：地址只用 `192.0.2.0/24` 与 `2001:db8::/32`，域名只用 `.invalid`。

## 恢复备份对话框

Hub 在接收备份前先验证当前密码：`POST /api/db/restore/authorize {current_password}` 返回票据，之后每个分片都带票据上传（`admin/src/lib/api.ts` 的 `restoreBackup(file, currentPassword, …)`）。恢复会把账号和密码一并换成备份里的，所以恢复对话框有「当前密码」字段：

- 字段沿用安全页的 `Field` 与 `PasswordInput`：标签在上，显示/隐藏按钮在框内，提示与错误共用框下的一行；提示说明为什么需要密码；
- 顺序为说明、当前密码、「我已保留当前数据的备份」，打开时焦点在密码框；Tab 顺序为密码、显示密码、复选框、取消、确认恢复；勾选后在密码框中按 Enter 等同确认；
- 密码为空或未勾选复选框时「确认恢复」禁用（Hub 对空密码返回 400，界面不会发出）；

| 状态 | 界面 |
| --- | --- |
| 默认 | 密码为空，主按钮禁用 |
| 已填 | 填写密码并勾选后主按钮可用 |
| 提交中 | 主按钮显示「正在验证密码…」并转圈，密码框和复选框禁用，取消可用 |
| 密码错误（403 `current password is incorrect`） | 字段级错误「当前密码不正确」替换提示行，字段标为无效，焦点回到密码框；与安全页相同，已输入的密码保留，修改后错误消失 |
| 被锁定或繁忙（429 `too many attempts, try again later`） | 复选框下方显示红色提示「尝试次数过多，请稍后再试」（`role=alert`），字段不标为无效，因为密码未必错误；焦点回到密码框，下次提交时提示消失 |
| 上传与校验 | 按钮显示已上传量，进度条和「校验归档与关系，完成后替换数据库」，完成后退出登录 |

错误不另写文案：两条 Hub 文本对应已有的中文词条「当前密码不正确」「尝试次数过多，请稍后再试」及其英文。

## 批量注册的节点名称

用注册密钥批量注册的节点使用随机名称 `node-xxxxxx`（6 位小写字母或数字），不再使用主机名，仍默认公开。批量注册对话框的说明写明这一点和改名位置（节点设置）。原型在窗口期内模拟注册的节点也用这种名称，由节点编号推出，截图和采集保持稳定。

## 参数

| 参数 | 值 |
| --- | --- |
| `theme` | `light`、`dark` |
| `lang` | `zh-CN`、`en`；不带时依次取上次选择和浏览器语言 |
| `state` | `loading`、`empty`、`error`、`offline`、`closed`、`history-error`、`history-empty`、`login`、`permission`、`sessions-error`、`no-dist` |
| `view` | `list`（公开页首次进入的视图） |
| `open` | `add`、`register`、`inspect-<id>` 或 `inspect-<id>-<settings\|billing\|install>` |

路由写在 hash 中：公开页用 `#/node/<id>`，后台用 `#/nodes`、`#/node/<id>`、`#/probes`、`#/notify`、`#/data`、`#/security`、`#/settings`。

## 文件

| 文件 | 内容 |
| --- | --- |
| `i18n.js`、`locale-en.js` | 界面语言：中文原文即键，`locale-en.js` 为英文词条，含单复数；切换语言不重新加载页面 |
| `fixtures.js` | 10 个节点、探测、设置、会话、数据库和 GeoLite 样本，字段与 `shared/nodes.ts` 和 `/api/*` 一致；样本名称附英文对照 |
| `format.js` | 与 `shared/format.ts`、`web/src/lib/format.ts` 相同的格式化规则，日期和数字按当前语言输出 |
| `sim.js` | 每 2 秒推送一次指标、离线与重连、历史和延迟样本、节点增删改 |
| `geo.js` | 陆地栅格、太阳直射点与高度角、国家/地区代表点 |
| `ui.jsx`、`charts.jsx`、`atlas.jsx`、`palette.jsx` | 控件、弹窗、图表、三维地球与流量、搜索面板 |
| `fleet.jsx`、`detail.jsx`、`public.jsx` | 公开页汇总、卡片、列表和节点详情 |
| `admin.jsx`、`admin-nodes.jsx`、`admin-sections.jsx` | 后台外壳、节点管理与各设置页 |
| `styles.css`、`pages.css`、`admin.css`、`system.css` | 设计变量与组件、公开页、后台、规范页 |
| `icons.js`、`land.js` | 由 `tools/build-assets.mjs` 生成，不手改 |

`icons.js` 取 lucide-static 1.34.0 中 81 个图标（ISC，许可证见 `vendor/lucide-LICENSE.txt`）。`land.js` 是 world-atlas 2.0.2 `land-110m` 按 0.5° 栅格化后的游程编码（ISC；数据源自 Natural Earth，公共领域）。

## 设计变量

所有样式只取 `styles.css` 中的变量，`tools/css-scale.cjs` 逐条检查：

- 字号 11、12、13、14、16、18、24、32、48、64；行高 1、1.25、1.5、1.7；字重 400、500、600、700；
- 间距 16px 以下取 2 的倍数，以上取 4 的倍数；图标 12、14、16、20、24；
- 圆角按层级取值：浮层（对话框、检查器、登录卡、保存条）20，页面卡片 16，卡片内的面板和控件 10，小按钮、页签和提示 6，标签与计量条全圆；嵌套时内层圆角等于外层减去间距；
- 时长 120ms 到 2400ms 共十档，缓动三种；颜色在主题块之外只用变量；
- 下载固定为蓝色（`--flow-down`）、上传固定为橙色（`--flow-up`），地球、图表、卡片和列表共用；图标与文字同行时垂直居中，数字行高为 1；
- 两列网格中的卡片两两成行且等高，数量为奇数时第一张占满一行；页签切换只改变颜色和下划线。

## 实现约定

- 地球用 Canvas 2D 绘制，不引入三维库；流量弧线的远端是按地区生成的示意点，不代表真实对端，只用现有的节点速率；
- 当地天色和昼夜只在浏览器中计算，不需要新接口；
- 后台把接口返回的错误文案交给 `T()`，有英文词条的按所选语言显示；
- 「等待首次连接」用现有 WS 节点列表判断；注册窗口期内的节点按管理员节点响应中的 `created_at` 与开启窗口时记录的 `register_since_id` 判定，重载后仍可读取；
- 流量推算只用本月已用量和已过时间，不新增存储。

## 检查

- `node designs/romi-next/tools/verify.cjs`：检查全部 JSX 和脚本的语法，并确认每条中文界面文案都经过 `T()`、在 `locale-en.js` 中有英文且没有多余词条；
- `node designs/romi-next/tools/css-scale.cjs`：检查四个样式表和 JSX 图标尺寸都在上面的变量表内；
- `node designs/romi-next/tools/exercise.cjs`：在浏览器中实测 60 个状态在两种主题、两种语言下无报错，打开的对话框和检查器完整容纳内容，英文页面不残留中文，公开页不显示后台数据；16 个页面在 320–1440px 两种语言下不溢出；12 个手机页面控件不低于 44px；键盘操作与焦点返回，含恢复对话框的焦点起点、Tab 顺序、禁用条件和密码错误后的焦点；减少动态效果；方向箭头与状态点和旁边文字居中、状态格每行数量一致、卡片标题不换行、两列网格的卡片成对等高、检查器切换页签尺寸不变；八个页面（含恢复对话框的错误和锁定状态）的实际字号和圆角都在变量表内；地球在两种主题下绘制并转动、速率越高流量等级越高；并采集 `captures/*.json`（英文为 `*.en.json`）；
- `node designs/romi-next/tools/shots.cjs`：生成 `screenshots/` 中的审阅截图：公开页、详情、登录和后台各页面的桌面与手机截图（中文和 `en-*` 英文），以及恢复对话框六个状态和已开启的批量注册窗口。

两个浏览器脚本都连接已运行的预览服务；设置 `CHROME=<路径>` 可改用本机 Chrome。原型用浏览器内 Babel 编译，只在 Chromium 中实测过；真实 iOS、Safari 和读屏器尚未验证。
