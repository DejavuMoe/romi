//! Traffic accumulation and billing periods.

use std::collections::HashMap;

use anyhow::{anyhow, Result};
use duckdb::{params, Connection, OptionalExt};
use tracing::{info, warn};

use crate::clock::{self, Date};

use super::history::{insert_metric_on, MetricRow};
use super::nodes::{persist_seen_on, touch_seen_on};
use super::{Db, Kind, Traffic, TrafficPatch};

/// When a report's time reaches `node.last_seen`. In between, the live session
/// holds it; the session's end writes it too (`agent_ws::release`).
#[derive(Clone, Copy, Debug)]
pub enum Seen {
    /// The first report of a session, which also decides whether the node's
    /// continuous-online span restarts (see [`Db::touch_seen`]).
    Arrived(i64),
    /// A report that opens a minute within a running session.
    Minute(i64),
    /// Any other report.
    Later,
}

/// The minute row a report closes, and what finishing it inside the report's
/// transaction needs.
#[derive(Clone, Debug)]
pub struct MinuteRow {
    pub ts: i64,
    pub row: MetricRow,
    /// `(seconds since the previous row, rx, tx the counters had moved since
    /// then before this report)`. The row's network rate adds what this report
    /// moves; without a mark it keeps the rate the agent reported.
    pub mark: Option<(i64, i64, i64)>,
}

impl Db {
    // ---- traffic ----

    /// Every node's counters in one query, because the node list renders a row per
    /// node and a query per node would queue the agents' writes behind it.
    ///
    /// The period counters are gated on the period they were written for. They
    /// restart lazily in `accumulate`, on the node's next report, so a node
    /// offline since before a boundary still holds the previous period's bytes on
    /// disk. This is the only reader, so the rule lives in one place.
    pub fn all_traffic(&self) -> HashMap<i64, Traffic> {
        // A failed read here is not worth failing the page over; the caller
        // renders zeros and the log carries the reason.
        self.try_all_traffic().unwrap_or_else(|e| {
            warn!("reading traffic failed: {e:#}");
            HashMap::new()
        })
    }

    /// [`Db::all_traffic`] for a caller that must tell a failed read from a hub
    /// with no traffic.
    pub fn try_all_traffic(&self) -> Result<HashMap<i64, Traffic>> {
        let rows = self.read_short(|conn| {
            let mut stmt = conn.prepare(
                "SELECT t.node_id, t.total_rx, t.total_tx, t.month_rx, t.month_tx, t.month_start,
                        t.day_rx, t.day_tx, t.day_start, n.traffic_reset_day
                 FROM traffic t JOIN node n ON n.id = t.node_id",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, i64>(6)?,
                    r.get::<_, i64>(7)?,
                    r.get::<_, String>(8)?,
                    r.get::<_, i64>(9)?,
                ))
            })?;
            Ok(rows.collect::<duckdb::Result<Vec<_>>>()?)
        })?;
        let today = Date::today();
        let day = today.to_string();
        Ok(rows
            .into_iter()
            .map(|(id, total_rx, total_tx, m_rx, m_tx, m_start, d_rx, d_tx, d_start, reset_day)| {
                // Zero rather than absent: a theme drawing a meter requires a
                // number.
                let current = |stored: &str, now: &str, rx: i64, tx: i64| {
                    if still_counting(stored, now) {
                        (rx, tx)
                    } else {
                        (0, 0)
                    }
                };
                let period = period_start(today, reset_day.max(1) as u32).to_string();
                let (month_rx, month_tx) = current(&m_start, &period, m_rx, m_tx);
                let (day_rx, day_tx) = current(&d_start, &day, d_rx, d_tx);
                let traffic = Traffic {
                    total_rx,
                    total_tx,
                    month_rx,
                    month_tx,
                    month_start: period,
                    day_rx,
                    day_tx,
                    // Nothing was folded to produce this reading.
                    moved_rx: 0,
                    moved_tx: 0,
                };
                (id, traffic)
            })
            .collect())
    }

    /// Folds one report's raw kernel counters into the node's running totals.
    ///
    /// A changed boot_id, or a counter that moved backwards, means the kernel
    /// restarted its counting; the total must not follow it downward. `None`
    /// denotes a report carrying no readable counters at all.
    ///
    /// The read-modify-write runs inside the writer's transaction, so two
    /// connections reporting for the same node cannot interleave and lose a
    /// delta -- and no lock is held across a wait.
    pub fn accumulate(&self, node_id: i64, boot_id: &str, counters: Option<(i64, i64)>) -> Result<Traffic> {
        let boot_id = boot_id.to_owned();
        let guard = self.guard();
        // A report racing its node's deletion is refused to the caller, not
        // inside the transaction: failing there would roll back the unrelated
        // telemetry sharing its group commit.
        let folded = self.write_batch(move |conn| {
            if !guard.lock().unwrap_or_else(|e| e.into_inner()).nodes.contains(&node_id) {
                return Ok(None);
            }
            accumulate_on(conn, node_id, &boot_id, counters).map(Some)
        })?;
        folded.ok_or_else(|| anyhow!("节点 {node_id} 已不存在，这次上报没有计入"))
    }

    /// Everything one report stores, in one writer job and therefore one
    /// commit: its counters folded into the totals, the minute row it closes,
    /// and its time when that is due (see [`Seen`]). Returns the totals as
    /// [`Db::accumulate`] does.
    pub fn record_report(
        &self,
        node_id: i64,
        boot_id: &str,
        counters: Option<(i64, i64)>,
        minute: Option<MinuteRow>,
        seen: Seen,
    ) -> Result<Traffic> {
        let boot_id = boot_id.to_owned();
        let guard = self.guard();
        let grace = self.online_grace_secs();
        let folded = self.write_batch(move |conn| {
            let mut known = guard.lock().unwrap_or_else(|e| e.into_inner());
            // Refused to the caller rather than failed in the transaction, as in
            // `accumulate`.
            if !known.nodes.contains(&node_id) {
                return Ok(None);
            }
            let traffic = accumulate_on(conn, node_id, &boot_id, counters)?;
            if let Some(minute) = &minute {
                let mut row = minute.row.clone();
                if let Some((elapsed, rx, tx)) = minute.mark {
                    let elapsed = elapsed.max(1);
                    row.net_rx = rx.saturating_add(traffic.moved_rx) / elapsed;
                    row.net_tx = tx.saturating_add(traffic.moved_tx) / elapsed;
                }
                insert_metric_on(conn, &mut known, node_id, minute.ts, &row)?;
            }
            match seen {
                Seen::Arrived(ts) => touch_seen_on(conn, node_id, ts, grace)?,
                Seen::Minute(ts) => persist_seen_on(conn, node_id, ts)?,
                Seen::Later => {}
            }
            Ok(Some(traffic))
        })?;
        folded.ok_or_else(|| anyhow!("节点 {node_id} 已不存在，这次上报没有计入"))
    }

    /// Allows the panel to correct a total, for example after moving a node to
    /// new hardware.
    ///
    /// The corrected month figures are stamped with the current period; otherwise
    /// they would belong to whichever period the row still held, `all_traffic`
    /// would read them back as zero, and the node's next report would restart the
    /// counter and discard the correction.
    /// Whether a node with this id existed; a missing one is an answer, not a
    /// storage failure.
    pub fn set_traffic(&self, node_id: i64, p: &TrafficPatch) -> Result<bool> {
        let (total_rx, total_tx, month_rx, month_tx) = (p.total_rx, p.total_tx, p.month_rx, p.month_tx);
        self.write(Kind::Solo, move |conn| {
            let reset_day: Option<i64> = conn
                .query_row("SELECT traffic_reset_day FROM node WHERE id=?1", [node_id], |r| r.get(0))
                .optional()?;
            let Some(reset_day) = reset_day else { return Ok(false) };
            let period = period_start(Date::today(), reset_day.max(1) as u32).to_string();
            conn.execute(
                "UPDATE traffic SET total_rx=COALESCE(?2,total_rx), total_tx=COALESCE(?3,total_tx),
                     month_rx=COALESCE(?4,CASE WHEN month_start>=?6 THEN month_rx ELSE 0 END),
                     month_tx=COALESCE(?5,CASE WHEN month_start>=?6 THEN month_tx ELSE 0 END), month_start=?6
                 WHERE node_id=?1",
                params![node_id, total_rx, total_tx, month_rx, month_tx, period],
            )?;
            Ok(true)
        })
    }
}

/// One node's counters, folded the same way for every caller.
fn accumulate_on(
    conn: &Connection,
    node_id: i64,
    boot_id: &str,
    counters: Option<(i64, i64)>,
) -> Result<Traffic> {
    let (
        prev_boot,
        last_rx,
        last_tx,
        mut total_rx,
        mut total_tx,
        mut month_rx,
        mut month_tx,
        month_start,
        mut day_rx,
        mut day_tx,
        day_start,
        reset_day,
    ) = conn
        .prepare_cached(
            "SELECT t.boot_id, t.last_rx, t.last_tx, t.total_rx, t.total_tx, t.month_rx, t.month_tx,
                    t.month_start, t.day_rx, t.day_tx, t.day_start, n.traffic_reset_day
             FROM traffic t JOIN node n ON n.id = t.node_id WHERE t.node_id=?1",
        )?
        .query_row([node_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, i64>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, i64>(8)?,
                r.get::<_, i64>(9)?,
                r.get::<_, String>(10)?,
                r.get::<_, i64>(11)?,
            ))
        })?;

    // Only bytes this hub observed a counter climb through are booked.
    // Without a baseline under this exact boot there is nothing to subtract
    // from, and a bare reading represents the machine's entire history.
    //
    // The baseline can be missing in three ways, all handled identically. A
    // first report has none. A reading that shrank under the same boot lost
    // one -- an interface included in the sum has disappeared -- so the
    // reading is the remainder of that history and booking it would count it
    // twice. A changed boot_id means the counters restarted or,
    // indistinguishably from here, that a second machine shares the token.
    //
    // A fourth case: no reading at all. The row is left exactly as it was,
    // since writing zero would realign the baseline to zero and book the next
    // report's lifetime counter as a single delta.
    let (d_rx, d_tx) = match counters {
        None => (0, 0),
        Some(_) if prev_boot.is_empty() || prev_boot != boot_id => {
            // Logged in either case: on a healthy node this is a reboot,
            // while one every few seconds indicates two machines sharing a
            // token.
            if !prev_boot.is_empty() {
                info!("node {node_id} reports a new boot; re-aligning");
            }
            (0, 0)
        }
        Some((rx, tx)) => ((rx.saturating_sub(last_rx)).max(0), (tx.saturating_sub(last_tx)).max(0)),
    };
    // Saturating rather than a plain `+`: the release profile disables
    // overflow checks, so a total near i64::MAX would wrap to a large
    // negative -- a lifetime figure that has decreased.
    total_rx = total_rx.saturating_add(d_rx);
    total_tx = total_tx.saturating_add(d_tx);
    month_rx = month_rx.saturating_add(d_rx);
    month_tx = month_tx.saturating_add(d_tx);
    day_rx = day_rx.saturating_add(d_rx);
    day_tx = day_tx.saturating_add(d_tx);

    // Both boundaries are calendar dates -- the day a provider resets an
    // allowance, the day a person means by "today" -- so both follow the
    // hub's local timezone rather than UTC.
    let period = period_start(Date::today(), reset_day.max(1) as u32).to_string();
    if !still_counting(&month_start, &period) {
        // A new billing period restarts the month counter but not the total.
        month_rx = d_rx;
        month_tx = d_tx;
    }
    let today = Date::today().to_string();
    if !still_counting(&day_start, &today) {
        day_rx = d_rx;
        day_tx = d_tx;
    }

    if let Some((rx, tx)) = counters {
        conn.prepare_cached(
            "UPDATE traffic SET boot_id=?2, last_rx=?3, last_tx=?4, total_rx=?5, total_tx=?6,
                            month_rx=?7, month_tx=?8, month_start=?9, day_rx=?10, day_tx=?11,
                            day_start=?12 WHERE node_id=?1",
        )?
        .execute(params![
            node_id, boot_id, rx, tx, total_rx, total_tx, month_rx, month_tx, period, day_rx, day_tx, today
        ])?;
    }
    Ok(Traffic {
        total_rx,
        total_tx,
        month_rx,
        month_tx,
        month_start: period,
        day_rx,
        day_tx,
        moved_rx: d_rx,
        moved_tx: d_tx,
    })
}

/// Moves a node's period counters onto the period a changed reset day defines.
///
/// The counter is exact for the bytes it booked, and only the stretch between
/// the old and the new period start changes hands. A start moved earlier adds
/// what history holds for that stretch; one moved later subtracts it, never
/// below zero. A manual correction is folded into the counter and recorded
/// nowhere else, so recounting the whole period from history would discard it;
/// moving only the difference keeps it once, inside the period that remains.
///
/// History is an estimate: a stored minute carries the average rate over about
/// sixty seconds, and an hour keeps the sum of its minutes. Bytes this hub
/// booked without a stored row -- an outage the next report's counters made up
/// for -- and minutes from before the node existed are not in it, so the
/// stretch counts what history holds and nothing more.
pub(super) fn rebase_period(
    conn: &Connection,
    node_id: i64,
    before: i64,
    after: i64,
    today: Date,
) -> Result<()> {
    let old = period_start(today, before.max(1) as u32);
    let new = period_start(today, after.max(1) as u32);
    if old == new {
        return Ok(());
    }
    let Some((rx, tx, start)) = conn
        .query_row("SELECT month_rx, month_tx, month_start FROM traffic WHERE node_id=?1", [node_id], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?))
        })
        .optional()?
    else {
        return Ok(());
    };
    // A counter written for an earlier period reads as zero, as in `all_traffic`.
    let (rx, tx) = if still_counting(&start, &old.to_string()) { (rx, tx) } else { (0, 0) };
    let (rx, tx) = if new < old {
        let (more_rx, more_tx) = recorded_bytes(conn, node_id, new, old)?;
        (rx.saturating_add(more_rx), tx.saturating_add(more_tx))
    } else {
        let (less_rx, less_tx) = recorded_bytes(conn, node_id, old, new)?;
        (rx.saturating_sub(less_rx).max(0), tx.saturating_sub(less_tx).max(0))
    };
    conn.execute(
        "UPDATE traffic SET month_rx=?2, month_tx=?3, month_start=?4 WHERE node_id=?1",
        params![node_id, rx, tx, new.to_string()],
    )?;
    Ok(())
}

/// The bytes a node's stored history accounts for between two local dates,
/// `from` included and `to` not.
///
/// A minute row holds the average rate over the interval since the row before,
/// which is a minute while an agent reports; an hour row holds the sum of the
/// minutes it replaced. Both multiply by sixty. An hour is taken whole by its
/// start, so on a hub whose midnight is not on the hour the boundary hour falls
/// to one side.
fn recorded_bytes(conn: &Connection, node_id: i64, from: Date, to: Date) -> Result<(i64, i64)> {
    Ok(conn.query_row(
        "SELECT CAST(LEAST(COALESCE(SUM(rx), 0) * 60, 9223372036854775807) AS BIGINT),
                CAST(LEAST(COALESCE(SUM(tx), 0) * 60, 9223372036854775807) AS BIGINT)
         FROM (SELECT net_rx::HUGEINT AS rx, net_tx::HUGEINT AS tx FROM metric
               WHERE node_id=?1 AND ts>=?2 AND ts<?3
               UNION ALL
               SELECT rx_sum::HUGEINT, tx_sum::HUGEINT FROM metric_hour
               WHERE node_id=?1 AND ts>=?2 AND ts<?3)",
        params![node_id, local_midnight(from), local_midnight(to)],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?)
}

/// Whether a counter stamped with the period or day `stored` still counts for
/// the one starting at `now`. Both are `YYYY-MM-DD`, which orders as text.
///
/// Only a later start restarts a counter. A stamp from after `now` is a clock
/// that has been set back -- an NTP correction across midnight, a changed
/// timezone, a host that booted with its clock ahead -- and the bytes under it
/// were counted by this hub all the same: they stay, and the next write stamps
/// them with `now`, so the boundary restarts the counter when it really comes.
/// Restarting on any difference lost the counter to every such step.
fn still_counting(stored: &str, now: &str) -> bool {
    stored >= now
}

/// The first moment of `date` in the hub's timezone, as unix seconds. A
/// midnight that a daylight-saving change skips becomes the first hour after it,
/// and one the clock shows twice is the second showing; see [`clock::instant`].
pub(super) fn local_midnight(date: Date) -> i64 {
    (0..24).find_map(|hour| clock::instant(date, hour)).unwrap_or_else(|| date.days() * 86_400)
}

/// Start of the billing period containing `today`, given a reset day of month.
/// A reset day past the end of a short month lands on that month's last day.
pub fn period_start(today: Date, reset_day: u32) -> Date {
    let day = reset_day.clamp(1, 31);
    let clamped = |y: i32, m: u32| Date::new(y, m, day.min(Date::days_in_month(y, m))).unwrap();
    let this = clamped(today.year(), today.month());
    if today >= this {
        this
    } else if today.month() == 1 {
        clamped(today.year() - 1, 12)
    } else {
        clamped(today.year(), today.month() - 1)
    }
}
