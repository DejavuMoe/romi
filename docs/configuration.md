# 配置参考

本页列出全部可配置项：安装器选项、启动参数、环境变量、后台设置与固定上限。操作步骤见[部署与升级](deployment.md)和[进阶配置](advanced.md)。

## 配置放在哪里

| 位置 | 内容 | 如何修改 |
| --- | --- | --- |
| Hub 安装器 | 访问地址、监听端口 | 重新运行安装器 |
| `/etc/romi/hub.env` | `ROMI_SITE` | 由安装器重写，不要手工编辑 |
| `/etc/romi/agent.env` | Agent 的地址、令牌、间隔、接口 | 重新运行 Agent 安装器 |
| 后台「设置」「通知」「安全」 | 公开页、历史保留、提醒、账号 | 在面板保存，立即生效 |
| 后台「节点」「监测」 | 每个节点和探测任务的参数 | 在面板保存，立即生效 |

每次安装都会按本次参数重写 `hub.env` 与服务文件，手工修改不会保留。

## Hub

### 安装器 `deploy/hub/install.sh`

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `--site URL` | 必填 | 用户访问面板的地址：`https://` 加域名，可带端口；不能是 IP、localhost，不能带路径 |
| `--port PORT` | `28080` | 回环监听端口；升级时需重复填写，并同步反向代理 |
| `--no-start` | 关 | 安装并切换版本，不启动服务；已在运行的 Hub 会先被停止 |
| `--root-prefix DIR` | 无 | 测试用：装到指定目录，写入服务文件但不创建账号、不启动服务 |
| `--require-systemd` | 关 | 找不到 `systemctl` 时失败，包括 `--root-prefix` 模式 |

### 启动参数 `romi-hub`

原生安装由服务文件传入这些参数，通常不需要自己填写。

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--listen ADDR` | `127.0.0.1:28080` | 监听地址；监听非回环地址时启动日志给出警告 |
| `--db PATH` | `romi.db`（安装后为 `/var/lib/romi/romi.duckdb`） | 数据库文件 |
| `--site URL` | 取 `ROMI_SITE` | 对外地址，用于生成安装命令和校验请求来源 |
| `--db-memory SIZE` | `512MB` | DuckDB 引擎的内存预算，不是进程内存上限 |
| `--db-threads N` | 核心数与 8 的较小值 | DuckDB 工作线程，1–64 |
| `--db-temp DIR` | `<db>.tmp`（安装后为 `/var/lib/romi/tmp`） | DuckDB 临时目录，上限 2GB |
| `--distribution-dir DIR` | 无 | 提供 Agent 安装脚本与二进制；未配置时 `/install.sh` 返回 503 |
| `--bootstrap-password-file PATH` | 无 | 把首次生成的管理员密码写入该文件（0600），而不是打印到终端 |
| `--version` | | 打印版本后退出，不打开数据库 |

### 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `ROMI_SITE` | 无 | 与 `--site` 相同，参数优先 |
| `ROMI_LOG` | `romi_hub=info,tower_http=warn` | 日志过滤规则，格式为 `模块=级别`，逗号分隔 |

## Agent

### 安装器 `/install.sh`

从你的 Hub 下载，面板会给出完整命令。

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `--server URL` | 必填 | Hub 的 HTTPS 地址；`http://` 只接受回环地址 |
| `--token-stdin` | 关 | 从标准输入读取节点令牌；不加时在终端交互输入 |
| `--register-key KEY` | 无 | 用批量注册窗口的短期 key 换取令牌 |
| `--interval SECONDS` | `5` | 上报间隔，3–60 的整数 |
| `--iface LIST` | 自动识别 | 统计流量的接口，逗号分隔；`-名称` 表示从默认集合排除 |
| `--init SYSTEM` | `auto` | `auto`、`systemd` 或 `openrc` |
| `--libc LIBC` | `auto` | `auto`、`gnu` 或 `musl`；自动模式只在 glibc 2.36+ 上选 GNU 构建 |
| `--no-start` | 关 | 安装并切换版本，不启动也不重启服务；已在运行的 Agent 继续使用旧版本 |
| `--root-prefix DIR` | 无 | 测试用：装到指定目录，写入服务文件但不创建账号、不启动服务 |
| `--require-systemd` | 关 | 找不到 `systemctl` 时失败 |

### 启动参数与环境变量 `romi-agent`

原生安装从 `/etc/romi/agent.env` 读取，Docker 从 compose 目录的 `agent.env` 读取。

| 参数 | 环境变量 | 默认 | 说明 |
| --- | --- | --- | --- |
| `--server URL` | `ROMI_SERVER` | 必填 | Hub 地址 |
| `--token TOKEN` | `ROMI_TOKEN` | 必填 | 节点令牌 |
| `--interval SECS` | `ROMI_INTERVAL` | `5` | 上报间隔，3–60 |
| `--iface LIST` | `ROMI_IFACE` | 自动识别 | 流量接口，写法同安装器 |
| `--insecure` | | 关 | 允许到远程 Hub 的明文 `ws://`，令牌明文传输；没有关闭证书校验的选项 |
| | `ROMI_HOST_ROOT` | 无 | 宿主根目录的挂载点，必须是绝对路径；Docker 的 `compose.yml` 设为 `/host` |
| `--version` | | | 打印版本后退出 |

## 后台设置

### 站点与数据

| 设置 | 默认 | 范围 |
| --- | --- | --- |
| 公开状态页 | 关闭 | 开 / 关 |
| 公开页默认视图 | 卡片 | 卡片 / 列表 |
| 在线宽限 | 5 分钟 | 1–60 分钟 |
| 分钟历史保留 | 30 天 | 1–3650 天；小时历史固定 365 天 |
| 周期维护 | 关闭 | 关闭 / 7 / 30 / 90 / 180 天 |
| 国家/地区数据库地址 | 空 | HTTPS 直链，不带凭据；文件 ≤ 32 MiB |

### 通知

| 设置 | 默认 | 范围 |
| --- | --- | --- |
| 离线提醒等待 | 3 分钟 | 1–30 分钟 |
| 流量阈值 | 80% | 0–100，0 为关闭；达到阈值和 100% 各提醒一次 |
| 到期提前天数 | 7 天 | 0–365，0 为关闭 |
| 后台登录提醒 | 开启 | 开 / 关 |

触发条件见[告警规则](domain.md#告警)。

### 通知渠道与模板

| 渠道 | 填写项 | 默认模板 |
| --- | --- | --- |
| Telegram | Bot 令牌、Chat ID、消息模板 | <code v-pre>{{title}}</code> 换行 <code v-pre>{{message}}</code> |
| Webhook | 地址、请求头、JSON 正文模板 | <code v-pre>{"event":"{{event}}","node":"{{node}}","title":"{{title}}","message":"{{message}}"}</code> |

Webhook 以 `POST` 发送，`Content-Type` 为 `application/json`。请求头每行一条，写作 `Name: value`。正文模板必须在替换后仍是合法 JSON，变量值会自动转义。

| 变量 | 内容 |
| --- | --- |
| <code v-pre>{{event}}</code> | 事件类型：`offline`、`online`、`traffic`、`expiry`、`renew`、`login`、`test` |
| <code v-pre>{{node}}</code> | 相关节点名称 |
| <code v-pre>{{title}}</code> | 标题 |
| <code v-pre>{{message}}</code> | 正文，可能有多行 |
| <code v-pre>{{site}}</code> | 站点名称；未设置时为 `Monitor` |
| <code v-pre>{{time}}</code> | 事件时间（Hub 本地时间） |

已保存的令牌和地址不回显；留空表示保留，模板留空保存则恢复默认。

### 账号

| 设置 | 默认 | 规则 |
| --- | --- | --- |
| 账号 | `admin` | 1–64 位字母、数字、`.`、`_`、`-` |
| 密码 | 首次随机生成 | 至少 12 字节；修改需要当前密码 |
| 登录会话 | | 有效期 14 天，可在「安全」页逐个撤销 |

### 节点与监测

| 设置 | 默认 | 范围 |
| --- | --- | --- |
| 公开状态页 | 公开 | 公开 / 私有 |
| 展示优先级 | 0 | 0–999999，越大越靠前 |
| 可用带宽 | 0（未设置） | 0–1000000 Mbps |
| 流量重置日 | | 1–31，短月落到月末 |
| 用量模式 | 双向合计 | 双向合计 / 上传 / 下载 / 较大值 |
| 付款周期 | | 月、季、半年、一年、两年、三年、一次性 |
| TCP 探测间隔 | | 5–3600 秒 |

## 固定上限

这些数值编入程序，不能配置。完整列表见[运行架构](architecture.md)。

| 项目 | 上限 |
| --- | --- |
| 批量注册窗口 | 1 小时，最多 100 个节点 |
| 每节点探测任务 | 64 个 |
| 匿名实时连接 | 64 个，每个来源 4 个 |
| 管理实时连接 | 32 个 |
| 历史查询窗口 | 匿名 7 天，管理 1 年 |
| 可恢复的备份 | 压缩后 ≤ 256 MiB |
| 登录失败锁定 | 同一来源失败 5 次后锁定 15 分钟 |

## 端口与路径

| 项目 | 值 |
| --- | --- |
| Hub 监听 | `127.0.0.1:28080` |
| 管理后台 | `/admin/` |
| 公开状态页 | `/` |
| 健康检查 | `GET /healthz` |
| 程序 | `/opt/romi/hub/`、`/opt/romi/agent/` |
| 数据 | `/var/lib/romi/` |
| 配置 | `/etc/romi/` |

完整目录结构见[部署 · 文件系统布局](deployment.md#文件系统布局)。
