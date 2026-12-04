//! Metric and probe history: ingest, bucketed queries and retention pruning.

use std::collections::HashMap;

use anyhow::Result;
use duckdb::{params, Connection};

use crate::clock;

use super::{queries, Db, Kind, PRUNE_SLICE};

impl Db {
    // ---- metrics ----

    pub fn insert_metric(&self, node_id: i64, ts: i64, m: &serde_json::Value) -> Result<()> {
        let f = |k: &str| m.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0);
        let n = |k: &str| m.get(k).and_then(|v| v.as_i64()).unwrap_or(0);
        let row = (
            f("cpu"),
            n("mem_used"),
            n("swap_used"),
            n("disk_used"),
            n("net_rx"),
            n("net_tx"),
            n("tcp"),
            n("udp"),
            n("procs"),
        );
        let extra = [
            m.get("zram_used").and_then(|v| v.as_i64()).filter(|n| *n >= 0),
            m.get("swap_disk_used").and_then(|v| v.as_i64()).filter(|n| *n >= 0),
            m.get("swapfile_used").and_then(|v| v.as_i64()).filter(|n| *n >= 0),
            m.get("swap_partition_used").and_then(|v| v.as_i64()).filter(|n| *n >= 0),
        ];
        let guard = self.guard();
        self.write_batch(move |conn| {
            let mut known = guard.lock().unwrap_or_else(|e| e.into_inner());
            // A report that was in flight when its node was deleted, or when a
            // restore replaced the database, must not create a row for a node
            // that is no longer there. `guard` knows because every deletion went
            // through this same thread.
            if !known.nodes.contains(&node_id) {
                return Ok(());
            }
            if known.minutes.get(&node_id).is_some_and(|newest| *newest >= ts) {
                // This minute may already have a row: the agent reconnected inside
                // it, or the hub's clock stepped back onto minutes it had already
                // written. The row is replaced -- the primary key makes that the
                // only legal way to write it twice. Anything newer than the newest
                // stamp cannot collide and skips the delete.
                conn.prepare("DELETE FROM metric WHERE node_id=?1 AND ts=?2")?
                    .execute(params![node_id, ts])?;
            }
            conn.prepare(
                "INSERT INTO metric
                   (node_id, ts, cpu, mem_used, swap_used, disk_used, net_rx, net_tx, tcp, udp, procs, zram_used, swap_disk_used, swapfile_used, swap_partition_used)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)",
            )?
            .execute(params![node_id, ts, row.0, row.1, row.2, row.3, row.4, row.5, row.6, row.7, row.8, extra[0],extra[1],extra[2],extra[3]])?;
            let newest = known.minutes.entry(node_id).or_insert(ts);
            *newest = (*newest).max(ts);
            Ok(())
        })
    }

    /// History for one node, thinned to one sample every `step` seconds.
    ///
    /// Bucketed rather than filtered on a multiple of `step`: rows normally land
    /// on the minute, but nothing enforces it, and a filter would return nothing
    /// for a stamp falling between grid lines.
    ///
    /// Averaged over the bucket rather than sampled from it, and truncated rather
    /// than rounded: the API contract is truncation, while DuckDB's
    /// `CAST(double AS BIGINT)` rounds to nearest. The truncation is therefore
    /// written out with `TRUNC`, and integer division with `//` -- `/` in DuckDB
    /// is floating-point division and would leave the bucket arithmetic to
    /// floating point.
    pub fn metrics(&self, node_id: i64, since: i64, step: i64) -> Result<Vec<serde_json::Value>> {
        self.read_bounded(move |conn| {
            let step = history_step(conn, "metric_hour", node_id, since, step)?;
            let mut stmt = conn.prepare(queries::METRICS_SQL)?;
            let rows = stmt.query_map(params![node_id, since, step], |r| {
                Ok(serde_json::json!({
                    "step": step, "ts": r.get::<_, i64>(0)?, "cpu": r.get::<_, f64>(1)?,
                    "mem_used": r.get::<_, i64>(2)?, "disk_used": r.get::<_, i64>(3)?,
                    "net_rx": r.get::<_, i64>(4)?, "net_tx": r.get::<_, i64>(5)?,
                    "tcp": r.get::<_, Option<i64>>(6)?,
                    "udp": r.get::<_, Option<i64>>(7)?,
                    "procs": r.get::<_, Option<i64>>(8)?,
                    "zram_used": r.get::<_, Option<i64>>(9)?,
                    "swap_disk_used": r.get::<_, Option<i64>>(10)?,
                    "swapfile_used": r.get::<_, Option<i64>>(11)?,
                    "swap_partition_used": r.get::<_, Option<i64>>(12)?,

                }))
            })?;
            Ok(rows.collect::<duckdb::Result<Vec<_>>>()?)
        })
    }

    /// Drops history beyond the retention window. Traffic totals live in their
    /// own table precisely so history can be pruned freely.
    pub fn prune(&self, keep_days: i64) -> Result<usize> {
        let now = clock::now();
        let cutoff = (now - keep_days.clamp(0, 3650) * 86_400) / 3600 * 3600;
        let oldest = (now - 365 * 86_400) / 3600 * 3600;
        self.write(Kind::Solo, move |conn| {
            // At most one day of minutes per transaction. A backlog -- a lowered
            // retention, a Hub that was down -- would otherwise roll and delete
            // millions of rows in one commit, and on DuckDB 2.0 a commit that
            // runs out of memory invalidates the database. Each slice rolls and
            // deletes the same hours together, so a slice is still idempotent
            // and a failure leaves the earlier slices done and the rest for the
            // next prune.
            let first: Option<i64> = conn.query_row(
                "SELECT LEAST((SELECT MIN(ts) FROM metric WHERE ts < ?1), (SELECT MIN(ts) FROM ping_record WHERE ts < ?1))",
                [cutoff],
                |r| r.get(0),
            )?;
            let mut pruned = 0;
            let mut from = first.map_or(cutoff, |ts| ts.div_euclid(3600) * 3600);
            loop {
                let until = (from + PRUNE_SLICE).min(cutoff);
                let tx = conn.unchecked_transaction()?;
                tx.execute(queries::ROLL_METRICS_SQL, params![until, oldest])?;
                tx.execute(queries::ROLL_PINGS_SQL, params![until, oldest])?;
                pruned += tx.execute("DELETE FROM metric WHERE ts < ?1", [until])?;
                pruned += tx.execute("DELETE FROM ping_record WHERE ts < ?1", [until])?;
                if until == cutoff {
                    tx.execute("DELETE FROM metric_hour WHERE ts < ?1", [oldest])?;
                    tx.execute("DELETE FROM ping_hour WHERE ts < ?1", [oldest])?;
                }
                tx.commit()?;
                if until == cutoff {
                    break;
                }
                from = until;
            }
            Ok(pruned)
        })
    }

    /// Files one probe result, and only under a probe this node is assigned.
    ///
    /// The assignment is tested inside the statement because that is the only
    /// place it is atomic with the write. Two cases arrive without an assignment:
    /// a result already in flight when the panel deleted its probe, and a node
    /// token in the wrong hands -- every other write an agent can cause is
    /// bounded, while `task_id` is chosen by the reporter.
    pub fn insert_ping(&self, node_id: i64, task_id: i64, ts: i64, latency: i64) -> Result<()> {
        let guard = self.guard();
        self.write_batch(move |conn| {
            let mut known = guard.lock().unwrap_or_else(|e| e.into_inner());
            // Only under a probe this node is assigned. Tested here rather than in
            // the statement because the assignment table is small and already
            // known: the `WHERE EXISTS` that replaces it costs sixteen times what
            // the insert does.
            if !known.assignments.contains(&(node_id, task_id)) {
                return Ok(());
            }
            let key = (node_id, task_id);
            if known.stamps.get(&key).is_some_and(|newest| *newest >= ts) {
                conn.prepare("DELETE FROM ping_record WHERE node_id=?1 AND ts=?2 AND task_id=?3")?
                    .execute(params![node_id, ts, task_id])?;
            }
            conn.prepare("INSERT INTO ping_record (node_id, task_id, ts, latency) VALUES (?1,?2,?3,?4)")?
                .execute(params![node_id, task_id, ts, latency])?;
            let newest = known.stamps.entry(key).or_insert(ts);
            *newest = (*newest).max(ts);
            Ok(())
        })
    }

    /// Probe results for one node, one sample per probe per `step` seconds: the
    /// bucket's median round trip, its range, and the proportion lost.
    ///
    /// The probe-row query returns rows in time order, so a bucket is complete the
    /// moment the next opens and only one is held at a time.
    ///
    /// Returns the buckets and, alongside them, the proportion of the whole
    /// window each probe lost. The latter cannot be recovered from the former:
    /// [`close_bucket`] divides within each bucket and keeps only the quotient,
    /// so averaging those percentages would weight a bucket holding one sample
    /// equally with one holding twelve. Probes that lost nothing are omitted, as
    /// `loss` is per bucket.
    pub fn ping_records(
        &self,
        node_id: i64,
        since: i64,
        step: i64,
    ) -> Result<(Vec<serde_json::Value>, serde_json::Value)> {
        self.read_bounded(move |conn| {
            let step = history_step(conn, "ping_hour", node_id, since, step)?;
            let mut stmt = conn.prepare(queries::PING_ROWS_SQL)?;
            let mut rows = stmt.query(params![node_id, since, step])?;
            let mut out = Vec::new();
            // Per probe in the bucket being filled: what answered, and how many
            // did not.
            let mut open: Vec<PingBucket> = Vec::new();
            // Per probe across the whole window: how many were lost, out of how
            // many.
            let mut totals: HashMap<i64, (i64, i64)> = HashMap::new();
            let mut bucket = 0;
            while let Some(row) = rows.next()? {
                let (b, task, latency) =
                    (row.get::<_, i64>(0)?, row.get::<_, i64>(1)?, row.get::<_, i64>(2)?);
                let samples = row.get::<_, i64>(3)?;
                if b != bucket {
                    close_bucket(&mut out, &mut open, bucket);
                    bucket = b;
                }
                let seen = totals.entry(task).or_insert((0, 0));
                seen.1 += samples;
                let probe = match open.iter().position(|(id, ..)| *id == task) {
                    Some(at) => &mut open[at],
                    None => {
                        open.push((task, Vec::new(), 0));
                        open.last_mut().expect("just pushed")
                    }
                };
                // A timeout is stored as -1: excluded from the median and counted
                // instead.
                if latency < 0 {
                    probe.2 += samples;
                    seen.0 += samples;
                } else {
                    probe.1.push((latency, samples));
                }
            }
            close_bucket(&mut out, &mut open, bucket);
            // Unrounded: the caller decides how to render it, and rounding here
            // would turn 0.14% into the 0% that denotes no loss at all.
            let loss: serde_json::Map<String, serde_json::Value> = totals
                .into_iter()
                .filter(|(_, (lost, _))| *lost > 0)
                .map(|(task, (lost, samples))| {
                    (task.to_string(), serde_json::json!(100.0 * lost as f64 / samples as f64))
                })
                .collect();
            Ok((out, serde_json::Value::Object(loss)))
        })
    }
}

/// Turns one finished bucket into a row per probe, stamped with the bucket's
/// start so every series lands on the same grid.
///
/// Median rather than mean: one SYN retransmit is tens of milliseconds and would
/// drag a mean, and it is the reading that is wrong rather than the link.
///
/// `latency` is null when an entire bucket timed out. `loss` is the percentage
/// that did, included only when non-zero -- a healthy day is 2,880 rows, and
/// `"loss":0` on each would add 29 kB of nothing. Rounded up, so that the absence
/// of a `loss` key means no timeouts occurred.
fn history_step(conn: &Connection, hourly_table: &str, node: i64, since: i64, step: i64) -> Result<i64> {
    anyhow::ensure!((1..=365 * 86400).contains(&step), "unsupported history bucket width");
    if step >= 3600 && step % 3600 == 0 {
        return Ok(step);
    }
    let hourly: bool = conn.query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM {hourly_table} WHERE node_id=?1 AND ts>=?2 LIMIT 1)"),
        params![node, since],
        |row| row.get(0),
    )?;
    // Bind an hour-aligned constant width; a rolled-up hour cannot be split
    // accurately across a finer or non-hour-aligned bucket boundary.
    Ok(if hourly { ((step.max(3600) + 3599) / 3600) * 3600 } else { step })
}

type PingBucket = (i64, Vec<(i64, i64)>, i64);

fn close_bucket(out: &mut Vec<serde_json::Value>, open: &mut Vec<PingBucket>, ts: i64) {
    // Ordered by probe rather than by which answered first in this bucket, since
    // the chart shades its lines by arrival order.
    open.sort_unstable_by_key(|(task, ..)| *task);
    for (task, mut answered, lost) in open.drain(..) {
        answered.sort_unstable();
        let count: i64 = answered.iter().map(|(_, count)| count).sum();
        let at = |position: i64| {
            let mut seen = 0;
            for &(value, samples) in &answered {
                seen += samples;
                if seen > position {
                    return value;
                }
            }
            unreachable!("rank is inside the histogram")
        };
        let middle = match count {
            0 => None,
            n if n % 2 == 1 => Some(at(n / 2)),
            // The midpoint from the gap rather than the sum: the values are
            // sorted and none is negative, so the gap always fits, while two
            // readings near i64::MAX added together wrap in a release build and
            // panic in a debug one. The column holds whatever was once written.
            n => {
                let (lower, upper) = (at(n / 2 - 1), at(n / 2));
                Some(lower + (upper - lower) / 2)
            }
        };
        let mut row = serde_json::json!({"task_id": task, "ts": ts, "latency": middle});
        // Only when the bucket actually varied. At the hour and six-hour windows a
        // bucket holds one sample, and a band would be a zero-height ribbon under
        // every line.
        if let (Some((lo, _)), Some((hi, _))) = (answered.first(), answered.last()) {
            if hi > lo {
                row["band"] = serde_json::json!([lo, hi]);
            }
        }
        if lost > 0 {
            let total = count + lost;
            row["loss"] = ((100 * lost + total - 1) / total).into();
        }
        out.push(row);
    }
}
