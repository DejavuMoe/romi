# 当前 UI 能力与状态

本文只记录现有源码的能力与交互保证；界面不变量见[界面约束](../product/constraints.md)，检查命令见[测试](../testing.md)。

## 用户与页面

匿名访客查看已公开节点；管理员管理节点、探测、通知、凭据和数据。

| Surface ID | 生产入口 | 操作 | 证据 |
| --- | --- | --- | --- |
| public | `/` | 地球两侧的状态带：左侧 `在线数 / 总数`、按数量分段的状态条、只在有异常时出现的离线/重连中/未连接筛选键（全部在线时显示一枚静态的“全部在线”）、地区表（最多直接显示 8 个，更多时由“显示全部 {n} 个地区”展开，不分页），右侧实时速率与近三分钟走势、今日/本期/累计流量表；卡片（CPU、内存、磁盘横排读数）/列表切换、站点默认视图、顶栏唯一的节点搜索（`/`、⌘K 或 Ctrl+K 打开搜索面板）、中英文与明暗切换、地球与昼夜图、进入详情/登录；状态页未公开时显示登录提示 | `web/src/App.tsx`、`Fleet.tsx`、`Globe.tsx`、`DayMap.tsx`、`Palette.tsx`、`Shell.tsx` |
| node-detail | `/node/{id}` | 页头直接放在画布上（无卡片外框、无小地球）；实时读数四格：CPU、内存、磁盘与网络（下载/上传合并为一张近三分钟走势），下方一行连接与进程摘要；按类别的系统/处理器/带宽信息，账单与流量三格；资源（CPU、RAM/ZRAM、Swap（单独成图，无磁盘交换空间时不显示）、磁盘、进程、TCP/UDP）、监测（逐任务延迟、范围与丢包，可削峰）与流量（上传/下载）三个页签，各自时间窗；图表/表格、同步十字线与拖选缩放；手机宽度（≤ 767px）下页签独占一行，时间范围改为下拉，图表/表格为仅图标的切换（保留可访问名称）；登录后在可折叠的“接入”中显示地址、接入标识、Agent 版本与备注；返回/深链 | `web/src/components/NodeDetail.tsx`、`styles/detail.css` |
| login | `/admin/` 未登录态 | 账号密码（唯一登录方式）、错误提示、密码显示开关、语言与主题 | `admin/src/components/Login.tsx`、`auth.rs` |
| nodes | `/admin/nodes` | 只做管理：关注节点、按名称/地区/系统/IP/接入标识搜索、与公开页一致的四种状态筛选、网络管理列表（无负载列、无详情按钮）、双栈 IP 复制、Agent 版本、优先级；点击行或“管理”打开四页签检查器，检查器内“查看详情与历史”进入 `/node/{id}`；旧地址 `/admin/node/{id}` 转到 `/admin/nodes` 并打开该节点的检查器；新建/编辑/删除、带宽/协议、安装、轮换、流量修正与账单；三步添加等待首次上报 | `sections/nodes.tsx`、`sections/node-forms.tsx` |
| registration | 后台弹窗 | 开启/关闭注册窗口、复制短期命令、倒计时、窗口开启后新增节点列表；说明新节点默认公开、名称为随机的 `node-xxxxxx`、可在节点设置中修改 | `useRegisterWindow`、`RegisterDialog` |
| probes | `/admin/ping` | 新增/编辑/删除 host:port、间隔、节点指派；节点可筛选，可全选、仅选在线或清空 | `sections/probes.tsx`；`api::save_ping_task` |
| notifications | `/admin/notify` | Telegram/Webhook、凭据不回显、模板在光标处插入占位符与预览、Webhook 请求体 JSON 校验、按渠道测试且各渠道操作独立忙态、未保存禁用测试、提醒规则、节点离线开关 | `sections/notify.tsx`；`notify.rs` |
| data | `/admin/data` | 数据统计、下载备份、上传恢复（须填写当前密码并勾选已保留当前备份；密码错误就地提示并保留输入，尝试过多在复选框下提示；校验阶段不可取消）、取消、维护确认与周期配置；刷新失败时保留已显示的数据并提供重试 | `sections/data.tsx`；`api::db_*` |
| security | `/admin/security` | 修改账号/密码（需当前密码；改名也须同时设置至少 12 位的新密码）、会话删除（先确认）；会话列表读取失败在卡片内提示并可重试 | `sections/security.tsx`；`auth.rs` |
| settings | `/admin/settings` | 站点名、分钟保留期、公开页及默认视图、连续在线阈值、本地 GeoLite Country 更新；字段就地校验；站点、历史与在线两张卡片各自保存或放弃，保存一张不影响另一张未保存的输入 | `sections/settings.tsx`；`api::save_settings`、`geo.rs` |

## 领域对象与权限

详情的资源与流量页对访客提供 1 小时、6 小时、24 小时和 7 天窗口，登录后增加 30 天、90 天和 1 年；监测页对所有用户最多提供 24 小时。实际返回的桶宽由 Hub 决定，浏览器按页面像素提供点数预算。

节点包含身份、排序、公开性、静态硬件事实、在线态、最新指标、累计流量、账单与到期信息。
节点的 `public` 字段由编辑弹窗的「公开状态页」显示/不显示选择控制，管理列表同时保留「私有」标记。
探测对象包含名称、目标、间隔和节点集合；公开历史只给名称和结果，不公开探测目标/指派管理接口。
通知设置的凭据只返回已配置标记；未输入表示保持，清除是明确动作。

## 状态矩阵

| 流程 | Loading / Ready / Empty | Error / Retry | Disabled / Permission / Offline | Progress / Cancel |
| --- | --- | --- | --- | --- |
| 节点/公开页 | 首次加载、节点列表、无节点、无匹配结果 | 请求错误与重试；轮询回退 | 在线/重连中/离线/未连接；WebSocket 断开或节点请求失败时显示提示条，卡片视图同时淡化；匿名不可见节点不可直链读取；状态页未公开时显示登录提示 | WS 关闭后重连 |
| 节点详情 | 骨架、历史图、无历史 | 首次失败重试；刷新失败保留旧图 | 节点不存在或未公开 | 切页停止轮询 |
| 登录/会话 | 登录中、已登录 | 密码/网络错误 | 会话撤销退出 | 提交按钮忙态 |
| 节点创建/安装 | 创建、一次性令牌、安装命令 | 保存/复制错误 | 非 HTTPS 域名或分发缺失时禁止 provisioning | 弹窗取消；令牌轮换确认 |
| 探测 | 加载、任务、无任务 | 失败不可伪装成空表；重试 | 管理员权限；节点可选 | 保存忙态、删除确认 |
| 通知/设置/安全 | 加载与已配置值 | 加载重试、保存/测试错误 | 秘密脱敏；有未保存修改时禁用测试；修改账号/密码须填写当前密码，错误就地提示 | 保存/发送中 |
| 数据 | 统计、无明细 | 备份/恢复/维护失败；刷新失败保留已显示数据并重试 | 管理员权限；归档和分片有大小限制；未填当前密码或未勾选已保留备份时不能恢复；先验证当前密码，通过后才上传 | 验证密码与分片进度、AbortController 取消（校验阶段禁用）、恢复确认 |

## 连接状态、未保存的修改与确认

- 实时徽章有四种读法：实时、每 5 秒刷新、数据延迟、已断开。实时连接断开后，要等一次轮询成功才显示「每 5 秒刷新」，在此之前显示已断开；提示条相应说明页面在轮询还是在重连。
- 页面隐藏 30 秒后断开实时连接并停止轮询，重新显示时再连。
- 地球只响应明确的点击：悬停只高亮标记并暂停桌面端自转，不打开卡片、不转动地球；点击标记或地区行固定卡片并转向该地区，进入详情只能经卡片内的节点按钮；只有鼠标能拖动地球，触摸不拖动。
- 地球用单个 WebGL 画布绘制（无 WebGL 或上下文丢失时回退 Canvas 2D）：平时约 20 帧/秒，拖动或转向时随显示器刷新，静止且无动画时不绘制。
- 公开页的状态筛选与后台节点页的搜索词和状态筛选在进入节点详情再返回时保留，重新加载页面后清空。
- 检查器的四个页签各自保留未保存的输入；有修改的页签带标记，关闭检查器前先确认是否放弃。
- 添加节点在显示一次性令牌的一步关闭时先确认；清除 Telegram Bot Token 前先确认。
- 监测的节点选择按当前筛选结果全选、仅选在线或清空。
- 失败提示保留到手动关闭，成功提示自动消失；提示不拦截它下方控件的点击，只有关闭按钮可点。
- 空状态与错误状态里的重试按钮在请求结束前保持忙态。公开页直接打开的节点地址读取失败时显示错误并可重试。
- 离线提醒开关按下即显示所选状态，Hub 拒绝时退回；各节点的开关互不阻塞。
- 后台的检查器与节点详情把流量提醒线画在通知设置的流量阈值处；公开页固定画在 80%。
- 注册窗口的倒计时按 Hub 的时钟计算，不受浏览器时钟偏差影响。
- 会报错的字段预留错误行，出错时不推动下方控件；断线或离线只淡化图形，文字保持原色。
- 加载占位就是真实的卡片与状态带，尺寸与数据到达后一致，加载期间页面不移动。
- 切换卡片/列表、状态筛选或历史页签时，被切换的内容至少保留一屏高度（`.hold-view`），页面不因变短而回弹，按下的控件留在指针下。
- 弹窗打开时滚动条槽位换成等宽的右内边距（`shared/gutter.ts` 测量），页面不移动。
- 减少动画时停止呼吸点与环境动画，地球静止。
- 状态只有在线、重连中、离线、未连接四种叫法；日期统一为 `YYYY-MM-DD` 与 `YYYY-MM-DD HH:mm`。

## 接口映射

| 操作 | HTTP / WS | 失败语义 |
| --- | --- | --- |
| 页面身份 / 实时列表 | GET `/api/me`、GET `/api/nodes`、WS `/api/ws` | 401 改变访问状态；网络错误不等于空数据 |
| 节点历史 | GET `/api/nodes/{id}/metrics?hours=&points=&series=` | 权限、窗口上限、并发拒绝 |
| 登录/注销 | POST `/api/auth/login`（username/password）、POST `/api/auth/logout` | 会话 Cookie；返回 `{"ok":true}` |
| 节点变更 | POST `/api/nodes`、PUT/DELETE `/api/nodes/{id}` | 部分字段更新、删除级联/退休连接；后台通过优先级字段调整顺序，不调用批量顺序接口 PUT `/api/nodes/order` |
| 令牌/流量 | POST `/api/nodes/{id}/token`、PUT `/api/nodes/{id}/traffic` | 单次展示；空输入不得清零累计量 |
| 注册窗口 | POST/DELETE `/api/register-window` | 短期 key，关闭后交换失败；关闭返回 204，不解析 JSON |
| 探测 | GET/POST `/api/ping-tasks`、DELETE `/api/ping-tasks/{id}` | 目标/间隔/节点验证 |
| 通知/设置 | GET/PUT `/api/settings`、POST `/api/notify/test`（`channel` 为 `telegram` 或 `webhook`，不带时测试全部已配置渠道） | 整份 patch 先验证；敏感值不回显 |
| 会话 | GET `/api/sessions`、DELETE `/api/sessions/{id}` | 当前会话撤销后的页面恢复；撤销返回 204 |
| 数据 | GET `/api/db`、GET `/api/db/backup`、POST `/api/db/restore`、POST `/api/db/maintenance` | 有界上传、并发门限、恢复回滚 |
| GeoLite | GET/POST/DELETE `/api/geolite` | 管理权限、单任务、进度、取消（返回 204）、失败保留旧库 |

## 交互、可访问性与限制

当前使用 React、表单控件（下拉是自绘的按钮加列表，键盘操作与原生一致；日期与文件仍用原生控件，外观按设计变量绘制）、Radix Dialog（弹窗、检查器与搜索面板）、CSS 实现的图标按钮提示、SVG 历史图，以及 单画布 WebGL 地球（不可用时回退 Canvas 2D）与 canvas 昼夜图；有可见焦点、明暗主题、减少动画样式。
节点详情的历史页签按 ARIA tabs 实现：整组只占一个 Tab 停留点，方向键与 Home/End 切换并环绕、焦点跟随；页签的 `aria-controls` 只指向页面中存在的面板，面板以 `aria-labelledby` 指回所选页签。
公开卡片的链接只含节点名，点击卡片任意处都进入详情；状态、资源与账单数字作为卡片自身文字朗读，不被 `aria-label` 覆盖。
状态筛选键是可按下的按钮，卡片/列表是单选组；搜索面板用方向键选择、Enter 打开、Esc 关闭。
公开页的列表/卡片选择在详情往返时保留；节点顺序规则见[领域规则](../domain.md)。

文案依据现有中文领域术语与实际接口；英文文本见 `shared/locale-en.ts`。状态页、节点详情和整个管理后台（登录、导航、节点管理，以及监测、通知、数据、安全和站点设置）的界面文字都经 `T()` 取词条，随所选语言显示中文或英文。语言跟随浏览器，可在顶栏切换并保存在本机，`<html lang>` 随之更新。

## 源码与验证

字号、间距、圆角、动效时长与颜色令牌只在 `styles/theme.css` 定义，刻度由 `scripts/check_css_scale.mjs`（`make check-css-scale`）检查；`styles/reset.css` 是级联层里的元素重置，其余样式表不分层，总是覆盖它。

| 界面 | 源码 | 验证 |
| --- | --- | --- |
| 状态页 | `web/src/App.tsx`、`web/src/components/`（`Fleet.tsx`、`Globe.tsx`、`DayMap.tsx`、`Palette.tsx`、`Shell.tsx`）、`web/src/lib/globe.ts`、`shared/geo.ts` | `e2e/approved-v15.spec.mjs`、`public.spec.mjs`、`steady.spec.mjs` |
| 节点详情 | `web/src/components/NodeDetail.tsx`、`charts.tsx`、`styles/detail.css` | `e2e/approved-v14.spec.mjs`、`navigation.spec.mjs`、`hardening.spec.mjs` |
| 登录与导航 | `admin/src/components/Login.tsx`、`Navigation.tsx`、`Admin.tsx` | `e2e/navigation.spec.mjs`、`admin.spec.mjs` |
| 节点管理与检查器 | `admin/src/components/sections/nodes.tsx`、`node-forms.tsx` | `e2e/v15-admin.spec.mjs`、`approved-v14.spec.mjs` |
| 监测、通知、数据、安全、设置 | `admin/src/components/sections/` | `e2e/v15-sections.spec.mjs`、`v16-restore.spec.mjs` |
| 响应头、匿名隔离与连接上限 | `server/src/frontend.rs`、`server/src/api/` | `e2e/hardening.spec.mjs`、`public.spec.mjs`、`visual-contract.spec.mjs` |
| 界面文案 | `shared/i18n.ts`、`shared/locale-en.ts` | `shared/i18n.test.ts` |

权限和分发前置条件以 Hub 为准，隐藏按钮不能代替服务端检查。
