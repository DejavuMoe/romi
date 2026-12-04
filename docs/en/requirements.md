# Feature scope

romi consists of one Hub and several Linux Agents. The Hub embeds the admin panel, the public status page and DuckDB, and needs no external database; the Agent collects metrics and runs TCP probes on the monitored host.

## Monitoring and history

- CPU, load, RAM, ZRAM, Swap, disk, network, process count, connection count and system uptime.
- Minute detail and hourly history; intervals with missing samples are left blank, and cumulative traffic does not decrease with history cleanup.
- TCP targets are probed from a chosen node, recording latency and packet loss. Probes do not include HTTP status code or page content checks.

## Nodes and notifications

- Node search, online status filter, display priority, billing and expiry date, traffic quota and available bandwidth.
- Single-node install, bulk registration window and token reissue; the exact version of the Agent is installed from your own Hub.
- Telegram and Webhook, with alerts for offline, recovery, traffic, expiry and admin sign-in.
- The public page is off by default; once it is on, visibility can be controlled per node, and anonymous responses hide admin addresses and credentials.

The status page supports cards and list, light and dark themes, and fits desktop and mobile; the interface text of the status page and the admin panel is available in Chinese and English. For usage instructions see [Daily use](guide.md), and for the field rules see [Nodes, traffic and alerts](domain.md).

## Platforms and limits

Linux x86_64 / ARM64 is supported. The Hub is provided only as a GNU build and needs glibc 2.36 or later and systemd; the Agent is provided as GNU and static musl builds, supports systemd / OpenRC, and also has a Docker image. HTTPS for the Hub is provided by a reverse proxy, and the Agent verifies public CA certificates. For installation requirements see [Deployment](deployment.md).

Not provided: remote terminal, arbitrary command execution, file management, automatic updates, multi-tenancy, distributed storage, or a Hub Docker image. Only built-in themes are provided, and third-party themes are not loaded.

## Development acceptance index

The IDs below link implementation and tests; they do not mean the current branch has already passed acceptance. For historical check records see [Verification records](../readiness.md).

| ID | Check scope | Implementation reference |
| --- | --- | --- |
| R-01 | Linux metrics; report interval is an integer from 3 to 60 seconds, default 5 seconds | `agent/src/collect.rs`, `agent/src/main.rs` |
| R-02 | Minute/hourly history, missing samples, cumulative amounts | [Storage](storage.md) |
| R-03 | TCP host:port, node assignment, 5–3600 second probe interval, latency and packet loss | `server/src/api/probes.rs`, Agent tests |
| R-04 | Total traffic and current-cycle traffic, four usage modes, cumulative amounts across restarts | [Domain rules](domain.md), `shared/format.ts` |
| R-05 | Notification channels, offline/recovery, traffic, expiry and renewal, admin sign-in | `server/src/notify.rs` |
| R-06 | Node management, billing, bandwidth, protocols, install, registration window and tokens | `admin/src/components/sections/` |
| R-07 | Public page and node defaults, anonymous field filtering | API authentication tests, public page E2E |
| R-08 | HTTPS Hub distributes the exact version of the Agent | `server/src/distribution.rs`, `deploy/` |
| R-09 | CPU/ABI, init system, Docker host metrics | Platform matrix and install drills |
| R-10 | Bounded backup/restore, original database kept on failure, old sessions not restored | `server/src/db/backup.rs` |
| R-11 | Limits on requests, connections, tasks, queues and archives | [Architecture](architecture.md), [Performance testing](bench.md) |
| R-12 | Light and dark themes, fits from 320px, keyboard and touch operation | [UI capabilities](ui/capabilities.md), browser checks |
