# romi storage architecture

romi has a single production persistence engine: embedded DuckDB. The server statically compiles engine v2.0.1 from source
through the crate `duckdb = "=1.20001.0"` (v0.2.0 and earlier used v1.5.5). It does not install or look up
`libduckdb` on the target host, and it does not fall back to any other database. The engine allocates memory through the system glibc malloc; jemalloc is not compiled in.

## Operations summary

| Question | Answer |
| --- | --- |
| How long is history kept | Minute detail is kept for 30 days by default (configurable from 1 to 3650); hourly history is fixed at 365 days, see [Two-tier history](#two-tier-history) |
| How to back up | Download from the **Data** page of the panel; do not copy the running database files, see [Backup format and limits](#backup-format-and-limits) |
| How large a backup can be | A backup larger than 256 MiB after compression cannot be restored on the same version |
| What a restore changes | It replaces all data, the account and password become those in the backup, and old sign-in sessions are invalidated, see [Restore order and rollback](#restore-order-and-rollback) |
| How to reclaim disk space | Run maintenance on the **Data** page, see [Maintenance](#maintenance) |
| Whether you can downgrade | A database or backup with a newer schema cannot be given to an older Hub, see [Schema](#schema) |

The sections below describe the implementation details.

## Two-tier history {#two-tier-history}

Minute detail is kept for 30 days by default (configurable from 1 to 3650 days in the admin panel). Older complete hours move into `metric_hour` / `ping_hour`,
and hourly data is kept for a fixed 365 days. Summarizing and deleting the same span of minute detail happen in the same transaction. Each transaction handles at most one day of minute detail; a backlog of several days is committed day by day. Repeated maintenance does not count anything twice, and if a run fails midway the days already committed are kept and the rest are left for the next cleanup.
Summaries cover only the most recent year: when the retention is longer than 365 days, older minute detail is deleted directly once it expires, and before that it is already outside the history query window.
Cumulative traffic is stored independently and does not decrease as history expires.

Metrics store the sample count and the weighted sum, so an hour with missing samples is not averaged as if it were complete. Integer sums use `DECIMAL(38,0)`,
because DuckDB's `HUGEINT` becomes DOUBLE when exported to Parquet and cannot be used for an exact backup round trip.
For TCP, each hour stores a count distribution of integer latencies; queries compute the median, range and loss rate from the counts, and never compute a "median of medians".
Minute and hourly data are combined at query time. The maximum window is one year for administrators and seven days for public queries.

Backup format 3 contains nine persistent tables (not including `session`) plus a manifest. Background maintenance runs on a blocking thread and does not occupy a Tokio
async worker thread. Agent reports, the activation step in which a reconnecting Agent waits for the old session's reports to finish, and the session re-issue after sign-out and credential changes
also wait for the writer on blocking threads. While the writer is busy, the heartbeats and probe pushes of Agent connections still go out as usual, and reports of the same session are still processed in order.
DuckDB's memory parameters limit only the engine budget; they are not an RSS limit for the whole Hub.

## Schema {#schema}

Table definitions follow the DDL in `server/src/db/schema.rs`: ten application tables, plus two metadata tables, `romi_schema` (the schema version and the engine that wrote it) and `romi_id` (ID allocation); the composite primary keys of history tables such as `metric` and `ping_record` remove duplicates.
The current schema is 4. A node stores its priority, bidirectional available bandwidth, IP protocol availability, the input unit of its quota, the start of its continuous online period, and the renewal anchor of its expiry date.
Schema 4 adds the renewal anchor: a schema 3 database (including one written by v0.2.0) is migrated when opened, and a backup of schema 3 or earlier is filled in when restored; both set the anchor to the expiry date at that time. Dates already truncated by earlier versions through successive renewals (for example 01-31 becoming 02-28 and then 03-28) cannot be recovered from the data and still renew on the truncated day of the month; the administrator can restore the intended day by entering the expiry date once more. The new column does not change the backup members or the manifest structure, so the backup format is still 3; a schema 4 backup cannot be restored on a schema 3 Hub.
In minute history only four fields can be null: ZRAM, regular Swap, Swapfile and swap partition. They stay null when they cannot be read; other minute metrics that are missing are stored as 0.
Hourly history is weighted by the valid sample count of each field and includes the process count and the TCP/UDP connection counts. The reading side uses the returned bucket width to break missing intervals, and does not fill in zeros or connect lines across null values.
Schema changes run inside a transaction when the database is opened; a database or backup with a newer schema cannot be given to an older Hub, and for the way back see [Deployment](deployment.md#upgrade-and-backup).
The local GeoLite Country file is `GeoLite2-Country.mmdb` in the same directory as the database. It is not part of the DuckDB backup and can be downloaded again after a restore.

## Files and startup {#files-and-startup}

Data is stored in the single file given by `--db` (default `romi.db`); `--db :memory:` is for tests only, and all data is lost on restart.

- Path does not exist: a new romi DuckDB database is created.
- Path does not exist but `<db>.replaced` does: this is the original database left by an interrupted file switch (a restore or a compaction). The Hub renames it and its WAL back to the path, opens it and logs the fact.
- Path exists and is a valid romi DuckDB database: it is opened directly.
- Path exists but is not a DuckDB file: startup is refused after reading only the 12-byte file header, and the original file is not loaded, rewritten, renamed or deleted; an empty file is treated as a new database.
- It is a DuckDB file that contains tables but has no `romi_schema` record: it is refused after opening, and no schema is written; a DuckDB file that contains no tables is initialized as a new database.

DuckDB allows only one process to read and write a database file. romi also holds an exclusive `<db>.lock` lock,
which rejects a second Hub process with an explicit Chinese error message, and also rejects opening the same path twice in one process (POSIX locks apply per process, so the engine's own lock cannot stop the latter).
The database file, `<db>.wal`, the spill directory and the lock file are all restricted to the current user (0600/0700).
Uploaded backups, exports, restore staging and compressed copies are all written in the same directory as the database, and the same file system needs enough free space.

When opening, the engine turns off extension auto-install and auto-load as well as community and unsigned extensions, and sets:

| Parameter | Default |
| --- | --- |
| `--db-memory` (`memory_limit`) | 512MB |
| `--db-threads` | The smaller of the machine's core count and 8; configurable from 1 to 64 |
| `--db-temp` (spill directory) | `<db>.tmp`, limited to 2GB |

DuckDB 2.0 also has an asynchronous I/O thread pool (`async_threads`), which defaults to 4 times the host's core count; the Hub uses 4 times `--db-threads` instead,
which is the same as the default on hosts with 8 cores or fewer and no longer grows with the core count on larger hosts.

The Parquet backup format is statically compiled into the binary, so no network access to fetch extensions is needed at runtime.

When DuckDB 2.0 meets a fatal error (for example running out of memory at commit), the whole database instance is invalidated and all later reads and writes report
`database has been invalidated`; 1.5.5 terminates the process directly on the same kind of error. The Hub exits with code 70 when it finds the database invalidated,
and systemd (`Restart=on-failure`) restarts it; committed transactions are in the database file or the WAL and are available as usual after the restart.
So that memory is not exhausted at commit, maintenance compaction estimates the memory it needs before copying, from the number of history rows that have primary keys (`metric`, `ping_record`, `metric_hour`, `ping_hour`),
see [Maintenance](#maintenance).

### Engine upgrade and file format {#engine-upgrade-and-file-format}

DuckDB 2.0 can directly open a database written by 1.5.5 (romi v0.2.0) together with its unmerged WAL, and keeps reading and writing it; the first start after the upgrade does not convert the file format.
A v0.2.0 database is also schema 3, and the new Hub migrates it to schema 4 when opening it (see [Schema](#schema)); after that v0.2.0 refuses to start with "schema version is 4, higher than the 3 this service supports",
which has nothing to do with the file format. The file format depends on which engine created the file, and decides whether DuckDB 1.5.5 itself can read it:

| File | Format | Readable by DuckDB 1.5.5 |
| --- | --- | --- |
| Created by 1.5.5, then opened by the new Hub and written to and CHECKPOINTed | Stays in the 1.x format (major header version 64) | Yes |
| A database newly created by the new Hub | 2.0 format | No |
| Restoring a backup: a new staging file replaces the original database | 2.0 format | No |
| Maintenance meets the compaction condition: copied to a new file and then replaced | 2.0 format | No |

1.5.5 opening a 2.0 format file reports `Trying to read a database file with version number 999, but we can only read versions between 64 and 68` and refuses to start.
Whether 1.5.5 can replay a WAL left by a crash after the new Hub wrote to a 1.x format file has not been verified. An upgraded database cannot be handed back to v0.2.0;
the supported way back is to restore, on v0.2.0, the backup downloaded before the upgrade, see [Deployment](deployment.md#upgrade-and-backup).

A backup is Parquet and independent of the database file format, but it carries a schema version: a backup exported by v0.3.0 is schema 4, and v0.2.0 refuses to restore it with "backup comes from a newer romi (schema 4, this version reads 3)".

## Write queue and group commit

All write operations are submitted to the single writer thread through a bounded channel:

- The channel capacity is 512. When the queue is full the caller blocks, instead of letting the in-memory window of uncommitted work grow without bound.
- After the writer takes a telemetry task, it keeps taking the telemetry tasks that follow immediately (up to 256 including the first), commits them in **one transaction**,
  and then answers each caller individually. This is group commit. Batching stops at a non-telemetry task, which is then executed on its own.
- A caller gets success only after `COMMIT` returns. Writes that were accepted but not committed exist only in the process queue, so the window lost on power failure is bounded:
  cumulative traffic can be made up from the Agent's next absolute counter report, while uncommitted minute metrics and probe results are not resent.

Operations fall into four semantic classes:

| Class | Examples | Behavior |
| --- | --- | --- |
| Batch | An Agent's traffic totals, minute metrics, probe results and last_seen | Shares group commit with other telemetry; see below for failure handling |
| Solo | Settings, nodes, sessions and retention cleanup | A separate transaction; an error does not affect other writes |
| Maintenance | CHECKPOINT, measuring reusable space | Does not advance the generation, and does not clear or reject queued writes |
| Replace | Restoring a backup, maintenance that meets the compaction condition | Drains and rejects queued writes of the old generation, stops readers at the moment the file is swapped; advances the generation whether it succeeds or fails |

DuckDB has no savepoints, and one failed statement poisons the whole transaction. So if one item in a batch of telemetry fails,
the writer first rolls that transaction back, then replays the batch item by item, each in its own transaction: only the item that failed gets a failure reply,
and the minute rows and probe results of the other nodes in the same batch are committed as usual. When `COMMIT` itself fails it cannot be blamed on one item, and the whole batch is reported as failed.

A backup snapshot is not a Replace. It does not go through the writer queue and reads inside a transaction on a reader connection;
so downloading a backup does not reject any accepted telemetry, does not disconnect Agents, and does not increase the generation.

The replace fence covers only the file swap itself. Building the restore staging database and copying the whole database for compaction can each last several minutes,
and during these two phases read-only requests (session validation, Agent token authentication, page and history reads) are not affected;
but they occupy the only writer, so any write (including creating a session at sign-in) waits in the queue
and, after the replacement completes, is rejected because the generation has advanced and has to be retried. This waiting happens on the blocking thread pool and does not occupy Tokio worker threads;
the exception is re-issuing a session after a restore completes, which still waits inside the request handler. Only the rename-and-reopen step needs to exclude readers.
A restore also retires all Agent sessions at its start: during the restore nodes show as offline, reports are discarded instead of queued, and when it completes the connections are closed and Agents reconnect.

## Reads and snapshots

Short metadata reads use the prototype connection, and history scans and backups use three analytic readers.
This way Agent authentication, sessions and the node list remain readable even when all history connections are busy.
The live view reads the copy of metrics most recently published by the Agent and does not wait for its database write in progress. Write ordering and
token revocation are protected by a per-session state lock. Every statement is prepared each time: `prepare_cached` in `duckdb` 1.10505.0
returns stale results after another connection commits; 1.20001.0 no longer reproduces this (`server/tests/duckdb_engine.rs` records the behavior), and whether to switch to statement caching is left for a separate measurement.

The three reader connections share one pool; when all are busy, a waiting query takes whichever is returned first. History queries carry a 30-second interrupt limit;
a slow query does not block the writer. A backup export likewise uses a reader connection and a single read-only transaction,
so several tables come from the same MVCC snapshot. The connection and the read side of the file replacement fence are held only while the tables are written out as Parquet; packing and compressing happen after both are returned.
A file switch that arrives while an export is reading waits for the read to finish before it asks for the fence, so no other read queues behind it.

## Identity and relational integrity {#identity-and-relational-integrity}

The ids of `node` and `ping_task` come from the `romi_id` allocation table and are allocated atomically inside a writer transaction through
`UPDATE ... RETURNING`. The allocator only moves forward: `resync_ids` uses `GREATEST` to raise `next`
to the largest existing id plus one and never lowers it, so after the last id is deleted and the Hub restarts it is still not issued again.
A restore also writes the current database's counters into the staging database as a lower bound, because a backup does not contain `romi_id`
and the ids of nodes created after the backup exist only in this counter. A delete transaction clears the object's history at the same time,
so a new object neither gets an old id nor inherits old history.

Deleting a node has to remove all of its keys from the primary key indexes of the history tables, which loads those indexes into memory. The memory needed is estimated in the same way as for maintenance compaction (see [Maintenance](#maintenance)):
when it exceeds `--db-memory`, `memory_limit` is raised temporarily before the delete and set back to the configured value after it. The loaded indexes stay in memory, and sometimes the configured value cannot be restored;
the Hub then closes and reopens the database file, which returns both the limit and that memory. Reads wait briefly while it does, and queued writes run as usual. When the estimate exceeds the host's memory budget the delete is refused, and the node and its history stay as they were.

DuckDB foreign keys do not support cascading deletes, and their check cannot see child-row deletions executed earlier in the same transaction.
romi therefore maintains the relationships explicitly inside the application transaction: deleting a node clears that node's traffic, metric, metric_hour,
ping_node, ping_record and ping_hour records and keeps the probe tasks themselves; deleting a probe task clears its assignments and history.
On restore, `verify_relationships` rejects any orphan before the switch.

## Backup format and limits {#backup-format-and-limits}

A backup is a gzip tar that contains:

- one Parquet member per persistent table;
- one `manifest.json`, which records the format and type (`romi-duckdb-backup`), the application schema version, the writing engine, the creation time, and the row count, byte count and SHA-256 of each table.

The `session` table is **not in the backup**. It is runtime security state, not business data: a restored database
always gets an empty `session` table created from the current schema, so a restore does not bring back sign-ins the administrator has already signed out.

Export has no size limit; a backup larger than 256 MiB is marked `restorable: false` in the report, cannot be restored on the same version, and you should shorten the retention or run maintenance first.
Reading a backup enforces four explicit limits at the same time: compressed file ≤ 256 MiB, member count ≤ 10 (9 persistent tables plus
the manifest), a single member expanded ≤ 256 MiB, and the total of all members expanded ≤ 1 GiB. Extraction streams to disk through a fixed 64 KiB
buffer and never reads a large member into memory as a whole; the manifest is the only member allowed to stay in memory,
and it has its own separate limit. Validation, path checks, duplicate member checks and digest checks are all completed before any staging database is created.
If the platform can provide free space information, an advisory disk space check is also made before the staging database is built (it requires at least twice the expanded size plus 16 MiB);
it is not a reservation, and the actual write errors still decide the outcome.

## Restore order and rollback {#restore-order-and-rollback}

The account and password after a restore are those in the backup, so before accepting an upload the current password is verified to obtain a restore ticket (see [Security boundaries](security-baseline.md));
chunks without a valid ticket are rejected before anything is written, and cannot start, truncate, resume or complete an upload.
A ticket expires after 15 idle minutes; an upload file without a valid ticket is removed by the hourly housekeeping, which also clears one left behind when the Hub starts.

A restore runs in the following order, placing the work that can fail before the old database is permanently discarded. The staging database is first created without the
`metric`, `metric_hour`, `ping_record` and `ping_hour` primary keys and bulk loaded, and then the ART indexes are built through
`ALTER TABLE ... ADD PRIMARY KEY`; this avoids DuckDB maintaining
large indexes row by row and exceeding the memory limit of normal service. A restore temporarily raises the staging
DuckDB memory limit according to the archive row counts, and returns an explicit error when the host's memory budget is insufficient, instead of letting the process be OOM killed. The budget is 3/4 of the usable memory less `--db-memory` (the instance in service keeps it throughout the restore), and never below `--db-memory`; usable memory is the smallest of physical memory, `MemTotal` in `/proc/meminfo`, and the memory limits of every cgroup the process is in:

1. Validate the archive (members, paths, count, expanded size, type, digests).
2. Build the complete new database in a scratch file, importing table by table and checking the row counts, column names and types.
3. Run the restore transformations in the same staging database: build the deferred primary keys (duplicate rows fail), clear the session table, remove settings of retired features, validate relationships, then raise the id allocator to the largest existing id and the current database's counters.
4. CHECKPOINT and close the staging database.
5. Run `CHECKPOINT` on the current database to fold the WAL into the main file; if this fails the restore is aborted and the original database is unchanged.
6. Activate inside the replace fence: close all connections to the old database, rename the original file together with `<db>.wal` to `.replaced` (`.replaced.wal`), and rename staging to the final path.
7. Reopen all read and write connections and then return success. After activation succeeds, the restore needs no further database changes.

The original file is deleted only after the new file has opened successfully; if the rename-and-publish fails or the new file fails to open, the original file and its WAL
are renamed back and reopened, and the rollback deletes only the WAL left by the new file. A failed restore therefore stays on the original database. An in-memory database replaces all persistent tables in a single transaction,
and every step that can fail is completed before `COMMIT`.

## Maintenance {#maintenance}

`POST /api/db/maintenance` and `Db::maintenance()`:

1. First summarize expired minute detail into the hourly tables, then delete expired minute detail and hourly data older than 365 days (cumulative traffic is not touched).
2. Run `CHECKPOINT` to fold the WAL into the main file.
3. Read the reusable space from `pragma_database_size()`.
4. Only when the reusable space is at least 4 MiB, copy to a new file and switch (Replace semantics). The copy rebuilds the primary key indexes of the history tables in the new file,
   and the memory needed is estimated as 128 MiB plus 80 bytes per row (about 1.1 GiB for 100 nodes and 30 days, roughly 13 million rows). When the estimate exceeds `--db-memory`,
   the `memory_limit` of the whole engine is raised temporarily to the estimate during the copy and restored to the configured value after the switch; the Hub process RSS rises correspondingly during this time.
   When the estimate exceeds 3/4 of usable memory (measured as for the restore budget, and exceeds `--db-memory`) no copy is made and an error is returned stating the required and available memory; the cleanup and CHECKPOINT already done are kept and the database stays in use as usual.
5. Report the number of rows cleaned `pruned`, the measured `freed` (disk byte difference), `reusable`, `compacted` and the file size.

### Retention and periodic maintenance

| Goal | How |
| --- | --- |
| Keep detail longer or shorter | Change the minute-history retention days on the **Settings** page (1–3650, default 30) |
| Reclaim disk space | Run maintenance once on the **Data** page |
| Automatic periodic maintenance | On the **Data** page, set periodic maintenance to 7, 30, 90 or 180 days; it is off by default |

Hourly history is always kept for 365 days. Neither cleanup nor maintenance resets cumulative traffic. A backup that is larger than 256 MiB after compression cannot be restored on the same version; shorten the retention or run maintenance first, see [Backup format and limits](#backup-format-and-limits).

## History queries

History queries (`Db::metrics` / `Db::ping_records`) filter on a single node id and then bucket by time.
With DuckDB's default parameters (`index_scan_percentage = 0.001`, `index_scan_max_count = 2048`), when the number of matching rows exceeds
the larger of 2048 and 0.1% of the table's rows, the ART index is not used; instead a sequential scan runs and the time range is pruned by the ts zone map.
For the measurement method see [Capacity benchmark](../bench.md).

## Monitoring and shutdown

The `queue` field of `GET /api/db` exposes writer queue diagnostics:

- `queued_ops_current` / `queue_capacity` / `batch_capacity`
- `accepted_ops_total` / `committed_ops_total` / `completed_ops_total` / `refused_ops_total` / `failed_ops_total` / `submit_failed_ops_total`
- `transactions_total` / `batch_transactions_total` / `batch_ops_total`
- `max_batch_size` / `average_batch_size`
- `queue_wait_us_*` and `transaction_us_*`

`committed_ops_total` counts operations, not transactions; a group commit containing N telemetry items
contributes N committed operations and 1 batch transaction. Tasks rejected by generation invalidation or
failed in execution are not counted as committed.

`Db::close()` first stops accepting new work, then deterministically waits for the writer to drain the accepted tasks and complete the final
CHECKPOINT; it then waits for all readers in progress, closes the prototype/reader/writer connections, and finally releases
`<db>.lock`. After close returns success no active storage handle uses the file any more, and the same path can be reopened immediately.
If the writer cannot finish, close waits rather than returning a result that says "success" while writes are still unfinished;
a hard kill is the job of the process supervisor.

When the last `Db` handle is dropped directly (without an explicit close), the same drain and close sequence also runs, so an
implicit drop does not release the file lock any earlier than a graceful shutdown.
