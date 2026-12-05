//! SQL text shared by the storage layer and the benchmark tooling.
//!
//! The benchmark binary includes this file directly so its `EXPLAIN ANALYZE`
//! output and direct timings describe exactly the statements production runs,
//! rather than a near-copy that can drift.

/// One node's metric history, thinned to one sample per `step` seconds.
///
/// Parameters: `?1` node id, `?2` window start, `?3` bucket width.
pub const METRICS_SQL: &str = "WITH history AS (
 SELECT ts, 1::BIGINT AS samples, cpu AS cpu_sum, mem_used::HUGEINT AS mem_sum,
        disk_used::HUGEINT AS disk_sum, net_rx::HUGEINT AS rx_sum, net_tx::HUGEINT AS tx_sum,
        tcp::HUGEINT AS tcp_sum, CASE WHEN tcp IS NULL THEN 0 ELSE 1 END AS tcp_samples, udp::HUGEINT AS udp_sum, CASE WHEN udp IS NULL THEN 0 ELSE 1 END AS udp_samples, procs::HUGEINT AS procs_sum, CASE WHEN procs IS NULL THEN 0 ELSE 1 END AS procs_samples, zram_used::HUGEINT AS zram_used_sum, CASE WHEN zram_used IS NULL THEN 0 ELSE 1 END AS zram_used_samples, swap_disk_used::HUGEINT AS swap_disk_used_sum, CASE WHEN swap_disk_used IS NULL THEN 0 ELSE 1 END AS swap_disk_used_samples, swapfile_used::HUGEINT AS swapfile_used_sum, CASE WHEN swapfile_used IS NULL THEN 0 ELSE 1 END AS swapfile_used_samples, swap_partition_used::HUGEINT AS swap_partition_used_sum, CASE WHEN swap_partition_used IS NULL THEN 0 ELSE 1 END AS swap_partition_used_samples
 FROM metric WHERE node_id=?1 AND ts>=?2
 UNION ALL
 SELECT ts, samples, cpu_sum, mem_sum, disk_sum, rx_sum, tx_sum, tcp_sum, tcp_samples, udp_sum, udp_samples, procs_sum, procs_samples, zram_used_sum, zram_used_samples, swap_disk_used_sum, swap_disk_used_samples, swapfile_used_sum, swapfile_used_samples, swap_partition_used_sum, swap_partition_used_samples
 FROM metric_hour WHERE node_id=?1 AND ts>=?2
 ) SELECT (MIN(ts)//?3)*?3, SUM(cpu_sum)/SUM(samples),
        CAST(TRUNC(SUM(mem_sum)/SUM(samples)) AS BIGINT),
        CAST(TRUNC(SUM(disk_sum)/SUM(samples)) AS BIGINT),
        CAST(TRUNC(SUM(rx_sum)/SUM(samples)) AS BIGINT),
        CAST(TRUNC(SUM(tx_sum)/SUM(samples)) AS BIGINT),
        CAST(TRUNC(SUM(tcp_sum)/NULLIF(SUM(tcp_samples),0)) AS BIGINT),
        CAST(TRUNC(SUM(udp_sum)/NULLIF(SUM(udp_samples),0)) AS BIGINT),
        CAST(TRUNC(SUM(procs_sum)/NULLIF(SUM(procs_samples),0)) AS BIGINT),
        CAST(TRUNC(SUM(zram_used_sum)/NULLIF(SUM(zram_used_samples),0)) AS BIGINT),
        CAST(TRUNC(SUM(swap_disk_used_sum)/NULLIF(SUM(swap_disk_used_samples),0)) AS BIGINT),
        CAST(TRUNC(SUM(swapfile_used_sum)/NULLIF(SUM(swapfile_used_samples),0)) AS BIGINT),
        CAST(TRUNC(SUM(swap_partition_used_sum)/NULLIF(SUM(swap_partition_used_samples),0)) AS BIGINT)
 FROM history GROUP BY ts//?3 ORDER BY 1";

/// One node's probe rows for a window, one row per sample.
///
/// Parameters: `?1` node id, `?2` window start, `?3` bucket width.
///
/// `//` rather than `/`: DuckDB's `/` is floating-point division, and a bucket
/// index that arrived as a float would make `bucket * step` a float too.
pub const PING_ROWS_SQL: &str = "WITH history AS (
 SELECT ts, task_id, latency, 1::BIGINT AS samples FROM ping_record WHERE node_id=?1 AND ts>=?2
 UNION ALL
 SELECT ts, task_id, latency, samples FROM ping_hour WHERE node_id=?1 AND ts>=?2
 ) SELECT ts//?3*?3, task_id, latency, CAST(SUM(samples) AS BIGINT) FROM history
 WHERE task_id IN (SELECT task_id FROM ping_node WHERE node_id=?1)
 GROUP BY 1,2,3 ORDER BY 1,2,3";

/// Hourly aggregation of the minute rows in `[?2, ?1)`, appended to
/// `metric_hour`.
///
/// Appended, not merged: an hour that already has a row -- a minute that
/// arrived after its hour was rolled -- gains a second one, and every reader
/// sums them. Each sum saturates at the `BIGINT` ceiling instead of failing the
/// prune on a reading no machine produces (`SUM` over `BIGINT` is computed
/// wider); a `NULL` sum of an absent figure stays `NULL`.
pub const ROLL_METRICS_SQL: &str = "INSERT INTO metric_hour (node_id, ts, samples, cpu_sum, mem_sum, disk_sum, rx_sum, tx_sum,
   tcp_sum, tcp_samples, udp_sum, udp_samples, procs_sum, procs_samples, zram_used_sum, zram_used_samples,
   swap_disk_used_sum, swap_disk_used_samples, swapfile_used_sum, swapfile_used_samples,
   swap_partition_used_sum, swap_partition_used_samples)
 SELECT node_id, hour, samples, cpu,
   CAST(CASE WHEN mem > 9223372036854775807 THEN 9223372036854775807 ELSE mem END AS BIGINT),
   CAST(CASE WHEN disk > 9223372036854775807 THEN 9223372036854775807 ELSE disk END AS BIGINT),
   CAST(CASE WHEN rx > 9223372036854775807 THEN 9223372036854775807 ELSE rx END AS BIGINT),
   CAST(CASE WHEN tx > 9223372036854775807 THEN 9223372036854775807 ELSE tx END AS BIGINT),
   CAST(CASE WHEN tcp > 9223372036854775807 THEN 9223372036854775807 ELSE tcp END AS BIGINT), tcp_n,
   CAST(CASE WHEN udp > 9223372036854775807 THEN 9223372036854775807 ELSE udp END AS BIGINT), udp_n,
   CAST(CASE WHEN procs > 9223372036854775807 THEN 9223372036854775807 ELSE procs END AS BIGINT), procs_n,
   CAST(CASE WHEN zram > 9223372036854775807 THEN 9223372036854775807 ELSE zram END AS BIGINT), zram_n,
   CAST(CASE WHEN swap_disk > 9223372036854775807 THEN 9223372036854775807 ELSE swap_disk END AS BIGINT), swap_disk_n,
   CAST(CASE WHEN swapfile > 9223372036854775807 THEN 9223372036854775807 ELSE swapfile END AS BIGINT), swapfile_n,
   CAST(CASE WHEN swap_partition > 9223372036854775807 THEN 9223372036854775807 ELSE swap_partition END AS BIGINT), swap_partition_n
 FROM (SELECT node_id, ts//3600*3600 AS hour, COUNT(*) AS samples, SUM(cpu) AS cpu,
         SUM(mem_used) AS mem, SUM(disk_used) AS disk, SUM(net_rx) AS rx, SUM(net_tx) AS tx,
         SUM(tcp) AS tcp, COUNT(tcp) AS tcp_n, SUM(udp) AS udp, COUNT(udp) AS udp_n,
         SUM(procs) AS procs, COUNT(procs) AS procs_n, SUM(zram_used) AS zram, COUNT(zram_used) AS zram_n,
         SUM(swap_disk_used) AS swap_disk, COUNT(swap_disk_used) AS swap_disk_n,
         SUM(swapfile_used) AS swapfile, COUNT(swapfile_used) AS swapfile_n,
         SUM(swap_partition_used) AS swap_partition, COUNT(swap_partition_used) AS swap_partition_n
       FROM metric WHERE ts < ?1 AND ts >= ?2 GROUP BY node_id, ts//3600)";

/// Hourly latency histogram of the probe rows in `[?2, ?1)`, appended to
/// `ping_hour`. Counts add up across rows of the same hour, as for
/// [`ROLL_METRICS_SQL`].
pub const ROLL_PINGS_SQL: &str = "INSERT INTO ping_hour (node_id, ts, task_id, latency, samples)
                 SELECT node_id, ts//3600*3600, task_id, latency, COUNT(*)
                 FROM ping_record WHERE ts < ?1 AND ts >= ?2 GROUP BY node_id, ts//3600, task_id, latency";
