# Runtime architecture and concurrency boundaries

The Hub is a single Rust process that embeds the admin panel, the public page and DuckDB; each Linux host runs one Agent. Module responsibilities and the end-to-end data flow are in the [Codebase guide](codebase-guide.md).

| Path | Handling | Limit |
| --- | --- | --- |
| HTTP requests | The request body is limited before routing; the panel submits a backup restore upload in 4 MiB chunks | Request body 64 KiB; a restore chunk request ≤ 8 MiB |
| Agent reports | A per-node session lock keeps reports in order; database changes are committed through the single writer before returning | WebSocket message and single frame 64 KiB; the Hub's push queue to a single Agent is 16; writer queue 512, at most 256 telemetry operations per batch |
| Live display | A snapshot consists of the in-memory copy the Agent has published plus the node configuration and cumulative traffic in DuckDB; the public and admin audiences are cached separately, and each audience is rebuilt about every 1.9 seconds; a connection's first frame is the whole list and later frames carry only the fields that changed, and a connection that missed a rebuild is sent the whole list again | Pushed every 2 seconds; 64 anonymous connections (at most 4 per source address, IPv6 counted by /64) and 32 admin connections; a page hidden for 30 seconds closes its connection and reconnects when shown again |
| History and backup | A history request is admitted first and, if over the limit, immediately gets 503 instead of queuing, and is then queried through the analytical reader; a backup reads the same MVCC snapshot | History concurrency 4 for anonymous plus another 2 for admin, 3 analytical readers, a 30-second interrupt limit on history queries; windows of 7 days for anonymous and 1 year for admin |
| Login | argon2 password verification, rejected rather than queued when over the concurrency limit | 1 verification at a time; per source (IPv6 by /64), locked for 15 minutes starting from the 5th failure |
| TCP probes | The Hub pushes tasks to online Agents, and the Agent keeps the timers of unchanged tasks | At most 64 tasks per node, at most 4 DNS blocking threads |
| Notifications | Scans connections and database state; events enter an in-process queue and are sent channel by channel | Queue 64, state scan every 30 seconds |

The replacement fence, write queuing and generation rules when restoring or compacting the database file are in [Storage](storage.md); the identity and public data boundary is in the [Security baseline](security-baseline.md).
