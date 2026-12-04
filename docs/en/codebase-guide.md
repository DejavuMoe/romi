# Codebase guide

This page describes the data flow between the Hub, the Agent, the frontends and the database, and lists the main source entry points. For installation and day-to-day operation see the [Quick start](quick-start.md) and the [Guide](guide.md). Concurrency limits, the storage implementation and field meanings are covered in [Architecture](architecture.md), [Storage](storage.md) and [Domain rules](domain.md).

## 1. System boundary and runtime shape

romi uses one Rust Hub to manage many Linux Agents. The Hub embeds the admin panel, the public status page and DuckDB. An Agent reads host facts and metrics on its own machine and runs the TCP connection probes the Hub assigns to it. Non-goals are listed in [Requirements](requirements.md). The Hub listens on `127.0.0.1:28080` by default, and external access goes through an HTTPS reverse proxy.

Agents report over WebSocket. The Hub keeps live state in memory and hands persistent data to the DuckDB writer thread. Browsers subscribe to live snapshots, while history and configuration are queried over HTTP. The notification module reads node state and sends alerts to Telegram or a Webhook.

| Code location | Main responsibility |
| --- | --- |
| `agent/src/collect.rs`, `agent/src/main.rs` | Linux collection, WebSocket reporting, reconnection and TCP probes |
| `server/src/main.rs`, `agent_ws.rs` | Startup, routing, Agent identity, report ordering and live state |
| `server/src/api/`, `auth.rs` | HTTP permissions, nodes and settings, login and sessions |
| `server/src/frontend.rs` | Embedded pages, static asset caching and security response headers |
| `server/src/db/` | DuckDB schema, single writer, history queries, backup and restore, maintenance |
| `server/src/notify.rs`, `geo.rs`, `distribution.rs` | Notifications, the local country database, verified Agent distribution |
| `server/src/clock.rs` | System clock, Gregorian date arithmetic, the Hub's local time zone (reads `TZ` and `/etc/localtime` through libc) |
| `admin/`, `web/`, `shared/`, `styles/` | Admin panel, public page, shared client contracts, text translation and styles |

The Hub's `App` holds the database, the connected Agents, snapshots kept separately for the public and admin audiences, query admission, the notification queue and the GeoLite state. `agents` and the browser snapshots are in-process state; node configuration, history, cumulative traffic and settings are in DuckDB. After a Hub restart, Agents reconnect and provide live data again; committed cumulative totals do not depend on the in-memory snapshots.

## 2. Frontends and browser data flow

| Entry | Responsibility | Source |
| --- | --- | --- |
| `/`, `/node/{id}` | Public status and node history; signed-in users can also see private nodes | `web/src/App.tsx`, `web/src/components/` |
| `/admin/`, `/admin/node/{id}` | Account login, node management and the same detail components | `admin/src/App.tsx`, `Navigation.tsx` |
| `/admin/nodes`, `ping`, `notify`, `data`, `security`, `settings` | Nodes, probes, notifications, data, account and site settings | `admin/src/components/sections/` |

For page operations see the [Guide](guide.md), for APIs and error states see [UI capabilities](ui/capabilities.md), and for layout and component mapping see [UI implementation](ui/implementation.md).

### Browser data and failure handling

On page load the browser requests `/api/me` (identity and site configuration) and `/api/nodes` (the initial node list) in parallel, and connects to `/api/ws`. The Hub periodically pushes a node snapshot generated per audience: the page connects with `?delta=1`, the first frame is the whole list and later frames carry only the fields that changed; a connection without that parameter receives the whole list in every frame. A page hidden for 30 seconds closes its connection and reconnects when shown again. If the WebSocket fails, the page polls every 5 seconds and tries to reconnect. When a session is revoked or the public page is closed, the server stops the existing connection, and the client re-reads its identity or goes to the login page. The detail history calls `/api/nodes/{id}/metrics?hours=&points=&series=` for the current tab. Switching the window cancels the old request, so stale data cannot overwrite the new window. Chart zoom stores a start and an end time and keeps that range across refreshes; an unzoomed window moves with the current time. The shared `shared/http.ts` keeps the HTTP status code and does not try to parse JSON for `204 No Content`.

The fields included in anonymous and admin views are described in the [Security baseline](security-baseline.md). Permissions are decided by the Hub's session and node-visibility checks; hiding a button in the UI is no substitute for them.

## 3. Business flows and data flow

### 3.1 First start, authentication and node enrollment

1. The Hub opens or initializes the database and generates a local administrator password on first start. A development run prints it once; a service installation writes it to a file with mode `0600` (see [Deployment](deployment.md#first-admin-credential)). The administrator password is stored as an Argon2 digest in `setting`.
2. Login checks the account and the password together. This is the only login method; session and rate-limit rules are in the [Security baseline](security-baseline.md).
3. When a node is added, the Hub atomically creates its `node` and `traffic` rows, obtains the ID from the allocator, and returns a long-lived token that is shown only once. The install command does not put the long-lived token on the shell command line; the installer reads it on the node's own host. The registration window is a separate entry point where a short-lived key is exchanged for each node's own long-lived token.
4. The Hub loads the local Agent distribution only at startup, after it passes version, size, SHA-256, ELF architecture and path checks; the distribution routes are described in [Deployment](deployment.md#distribution-state-and-config). The installer verifies the hash again after downloading the metadata and the binary, and can install a systemd or OpenRC service.
5. The Agent opens `/api/agent/ws` with `Authorization: Bearer`. The Hub then looks up the digest and activates the single session for that node; a node counts as online as soon as it connects. Rotating the token, deleting the node or restoring the database retires the old session and waits for in-flight reports to finish, so the old connection cannot keep writing.

### 3.2 Collection, accumulation and history

The Agent's `hello` reports the hostname, OS, kernel, architecture, CPU, capacities, version and the host's dual-stack addresses. The Hub writes these slowly changing facts to `node`. A report contains CPU and load, RAM, ZRAM, regular Swap, disk, network rates and absolute counters, connection count, process count and system uptime. The Agent reads them from Linux `/proc`, `/sys` and mount information and does not store billing totals; `--iface` optionally selects or excludes network interfaces.

After validating the reported fields, the Hub processes them serially under the per-node session lock. In `traffic` it compares the absolute `rx/tx` values of the same counter epoch and adds the non-negative increments to the lifetime, current-cycle and current-day counters. A first report, a restart, a change in the interface set or a counter regression only rebuilds the baseline. When there is no valid counter, no fake zero baseline is written. Billing cycles and usage modes are in [Domain rules](domain.md).

Each valid report refreshes the live in-memory snapshot, `node.last_seen` and the start of the continuous-online period. When a minute boundary is crossed, the Hub builds a minute row from the reports accumulated in that session: CPU, memory and similar values use the sample mean, and the network rate is computed from the change in the Hub's cumulative counters. There is at most one row per node per minute, and the live page still shows the latest report. History queries merge `metric` and `metric_hour` and take a weighted average over the returned bucket width; periods without samples stay blank. Retention and rollups are in [Storage](storage.md), and history admission and windows are in [Architecture](architecture.md).

### 3.3 TCP monitoring and notifications

An administrator saves probe targets, intervals and node assignments. The panel validates the interval in place before submitting, and the Hub rejects out-of-range values as well. The Hub validates `host:port` (IPv6 uses `[address]:port`) and the per-node task limit, replaces the task assignments in one transaction, and immediately pushes them to online Agents. The Agent keeps the timers of unchanged tasks, resolves DNS first and then tries up to 3 addresses; TCP handshake latency is recorded in milliseconds. A failed connection is written as `-1` and counts as packet loss, while a DNS resolution timeout produces no sample. The Hub accepts a result only if the node is still assigned that task, and writes it to `ping_record`. History buckets compute the median, range and loss rate from the distribution of integer latencies, and a failure is never treated as 0 ms.

The notification scan reads connection state and current-cycle traffic; alert rules are in [Domain rules](domain.md#alerts). When the queue is full or attempts are exhausted, a warning is logged and the notification is dropped, so "queued" in the UI does not mean delivered externally; the panel's "Send test" tries the target channel directly and reports its error.

### 3.4 Country database, backup and maintenance

The GeoLite Country download uses an HTTPS direct link specified by the administrator. On success it atomically replaces `GeoLite2-Country.mmdb` in the same directory as the database and updates country codes from the connection source IPs; limits are in [Deployment](deployment.md#country-region-database). Progress can be queried, the download can be cancelled, and a failure keeps the old database.

A restore upload is sent sequentially in 4 MiB chunks. Cancelling or leaving the Data page stops at a chunk boundary. The last chunk cannot be cancelled once sent, so "cancelled" appears only when the Hub has not received the last chunk. A successful restore clears the old sessions, gives the current operator a new session, and makes Agents reauthenticate and reconnect. Backup contents, restore order and maintenance steps are in [Storage](storage.md), and periodic maintenance is in [Domain rules](domain.md).

## 4. HTTP / WebSocket contract index

| Audience | Endpoint | Purpose and permission notes |
| --- | --- | --- |
| Browser visitor / administrator | `GET /api/me`, `GET /api/nodes`, `WS /api/ws` | Identity, visible nodes and live snapshots; when the public page is closed the anonymous list and stream are refused, and the stream is cut when an admin session becomes invalid |
| Browser visitor / administrator | `GET /api/nodes/{id}/metrics` | Per-node history; anonymous users can read only public nodes; windows and concurrency are limited |
| Login | `POST /api/auth/login`, `POST /api/auth/logout` | Account and password login and logout |
| Administrator | `POST /api/nodes`, `PUT/DELETE /api/nodes/{id}`, `PUT /api/nodes/order`, `POST /api/nodes/{id}/token`, `PUT /api/nodes/{id}/traffic` | Nodes, ordering, tokens and traffic correction; adding a node and reissuing a token additionally require an HTTPS domain entry |
| Administrator | `POST/DELETE /api/register-window`, `GET/POST /api/ping-tasks`, `DELETE /api/ping-tasks/{id}` | Registration window and probe tasks |
| Administrator | `GET/PUT /api/settings`, `GET /api/sessions`, `DELETE /api/sessions/{id}`, `POST /api/notify/test`, `GET/POST/DELETE /api/geolite` | Settings, sessions, channel tests and the country database |
| Administrator | `GET /api/db`, `GET /api/db/backup`, `POST /api/db/restore/authorize`, `POST /api/db/restore`, `POST /api/db/maintenance` | Data statistics, backup, restore and maintenance |
| Agent / installer | `WS /api/agent/ws`, `POST /api/agent/register`, `GET /api/agent/distribution`, `GET /install.sh`, `GET /agent/v{version}/{target}` | Node token, short-lived registration key and verified local distribution; the unversioned `GET /agent/{arch}` only tells the caller to use the versioned address; `GET /healthz` is the health check |

For live connections, a single source address over its limit gets 429, and exhausted anonymous or admin total seats get 503; a seat is returned immediately when the browser closes. Other limits are in [Architecture](architecture.md); routing details and failure states are defined by `server/src/main.rs` and `server/src/api/`.

## 5. DuckDB database design

### 5.1 Tables and relationships

Production persistence is a single DuckDB file given by `--db`; the schema, engine and backup format are in [Storage](storage.md). The table below covers ten application tables and two internal metadata tables.

| Table | Primary key / key fields | Purpose and relationships |
| --- | --- | --- |
| `setting` | `key`, `value` | Key-value settings for the site, the account password digest, notifications, retention, the registration window and so on; some values are credentials, so protect the database file |
| `romi_id` | `name`, `next` | Allocates IDs for `node` and `ping_task`; resynchronized to the largest existing ID each time the database is opened or restored |
| `romi_schema` | fixed `id=1`, `version`, `engine`, `written_by` | Application schema metadata and the writing version |
| `node` | `id`, unique `token_hash`; configuration, billing (including the renewal anchor `expiry_anchor`), hardware facts, addresses, `last_seen`, `online_since` | Main node table; the long-lived token is stored only as a SHA-256 digest, and addresses and notes are for the admin view only |
| `traffic` | `node_id`; `boot_id`, last absolute counters, lifetime / current-cycle / current-day bidirectional totals, cycle start | One-to-one with the node; independent of the history retention period |
| `metric` | `(node_id, ts)`; CPU, RAM/Swap/ZRAM, disk, network rates, connections/processes | At most one row per node per minute; only the four Swap source fields can be `NULL`, meaning an old Agent or a read failure |
| `metric_hour` | `(node_id, ts)`; `samples`, weighted sums per metric and valid sample counts | Hourly summary of expired minute data; large integer sums use `DECIMAL(38,0)` to keep Parquet round-trip precision |
| `ping_task` | `id`; name, target, interval | TCP probe definition |
| `ping_node` | `(task_id, node_id)` | Many-to-many assignment between tasks and executing nodes |
| `ping_record` | `(node_id, ts, task_id)`; `latency` | Probe samples; `-1` is a connection failure |
| `ping_hour` | `(node_id, ts, task_id, latency)`; `samples` | Hourly distribution counted by integer latency, from which the median, range and loss can be rebuilt |
| `session` | `token_hash`, `expires_at` | Login security state; present in the running database but not included in backups |

DuckDB does not declare foreign-key cascades on these tables. `Db::create_node` writes `node` and `traffic` in one transaction; `Db::save_ping_task` checks nodes and assignments and replaces all associations at once; deleting a node or probe task explicitly clears its history and associations in the same transaction. A restore checks for orphaned relationships before switching. The composite primary keys of `metric` and `ping_record` handle de-duplication; patch semantics distinguish a configuration field that was "not sent" from one that was "explicitly cleared", for example only `expires_at: null` clears the expiry date.
ID allocation rules are in [Storage](storage.md#identity-and-relational-integrity), and `a_deleted_id_stays_retired_across_a_restart` and `a_restore_does_not_reissue_ids_created_after_the_backup` cover them.

### 5.2 Reads, writes and file lifecycle

All mutations go through the single writer queue, telemetry of the same kind is merged into one transaction, and the caller is answered only after the commit succeeds. Short metadata reads use a separate connection, and history and backup use the analytical reader. The live node list comes from the Agents' most recently published copies and the committed configuration, so a slow query cannot block the page. The write queue, replacement fence, file lock, startup checks and shutdown order are in [Storage](storage.md).

## 6. Code verification entry points and review focus

| Fact to verify | Source and existing regression entry points |
| --- | --- |
| Page paths, states and interactions | `web/src/App.tsx`, `web/src/components/`, `admin/src/App.tsx` and `Navigation.tsx` (admin shell and navigation), `admin/src/components/Admin.tsx` (section routing), `admin/src/components/sections/` (individual pages); `e2e/public.spec.mjs`, `admin.spec.mjs`, `navigation.spec.mjs`, `hardening.spec.mjs`, `visual-contract.spec.mjs`, `approved-v12.spec.mjs` through `approved-v15.spec.mjs`, `v15-admin.spec.mjs`, `v15-sections.spec.mjs` |
| Agent reports and probes | `agent/src/collect.rs`, `agent/src/main.rs`, `server/src/agent_ws.rs`; Rust unit tests in each file |
| API permissions, nodes, authentication | `server/src/main.rs`, `server/src/api/` (`mod.rs` admin extractor and shared helpers, `origin.rs` origin and HTTPS domain entry checks, `nodes.rs`, `register.rs`, `history.rs`, `live.rs`, `probes.rs`, `settings.rs`, `data.rs`, `site.rs`), `server/src/auth.rs`, `server/src/frontend.rs`; the corresponding module tests |
| Accumulation, queries, schema, backup | `server/src/db/mod.rs` (handle, open, write queue, engine configuration), `writer.rs` (writer thread), `nodes.rs`, `traffic.rs`, `history.rs`, `ping.rs`, `settings.rs`, `sessions.rs`, `file.rs`, `model.rs`, `schema.rs`, `queries.rs`, `backup.rs`; `server/src/db/tests.rs`, `server/tests/duckdb_engine.rs` |
| Notifications, country database, distribution | `server/src/notify.rs`, `geo.rs`, `distribution.rs`; the corresponding module tests and `deploy/agent/install.sh` |
| Dates, month arithmetic, local time zone | `server/src/clock.rs`; `server/tests/clock.rs` compares day by day against chrono (a test-only dependency), and the time zone part runs one subprocess per `TZ` value |

When reviewing, keep three boundaries distinct: **online connection state** and the **alert offline decision** use different grace periods; **live rate** and **billing-cycle totals** come from different calculations; and **fields the API supports** do not necessarily have an admin panel action.
