//! The per-node history route and its admission limits.

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::json;

use crate::auth::authed;
use crate::clock;
use crate::{App, Shared};

use super::fail;

#[derive(Deserialize)]
pub struct Window {
    #[serde(default = "default_hours")]
    hours: i64,
    /// How many points the caller can draw. Absent means the full budget.
    points: Option<i64>,
    /// Which half the caller will draw, `metrics` or `ping`. Each tab draws one,
    /// and the other accounted for a third to two thirds of every response. Absent
    /// means both.
    series: Option<String>,
}

fn default_hours() -> i64 {
    6
}

/// How many history windows are built concurrently.
///
/// `PUBLIC_HOURS` bounds what one request costs; this bounds how many may run,
/// closing the same gap the password-verification gate closes on the anonymous
/// login path. DuckDB history reads now use the dedicated reader pool rather than
/// the writer connection, but large windows still scan enough rows to compete for
/// CPU and memory bandwidth. Four requests are admitted while the reader pool
/// holds three connections.
///
/// Refused rather than queued: admitting an unbounded backlog would preserve the
/// same expensive work and only move the overload later.
///
/// The scan stays in `spawn_blocking`: DuckDB work is synchronous, and keeping it
/// off Tokio's runtime prevents analytical reads from occupying async executor
/// threads. The permit is owned by the blocking closure rather than the handler,
/// so "in flight" measures the actual blocking work: a client that disconnects
/// drops the handler, not the scan it started, and the slot stays taken until
/// that scan returns.
pub(crate) const HISTORY_SLOTS: usize = 4;

/// Slots reserved for the signed-in operator, on top of the anonymous ceiling
/// above. Without them a busy status page answers the operator's own history
/// request with "try again", which is exactly when the charts are wanted.
pub(crate) const ADMIN_HISTORY_SLOTS: usize = 2;

/// Which halves of a history window were asked for, as `(metrics, ping)`; both
/// when none is named. `None` for a name that is neither: answering that with
/// two empty halves reads exactly like a window in which nothing was recorded.
fn wanted(series: Option<&str>) -> Option<(bool, bool)> {
    match series {
        None => Some((true, true)),
        Some("metrics") => Some((true, false)),
        Some("ping") => Some((false, true)),
        Some(_) => None,
    }
}

pub async fn metrics(
    State(app): State<Shared>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    Query(w): Query<Window>,
) -> Response {
    let full = authed(&app, &headers);
    if !readable(&app, full, id) {
        return (StatusCode::UNAUTHORIZED, "sign-in required").into_response();
    }
    // After the two point lookups above, so an unauthorised caller is told so
    // rather than asked to retry later.
    let Ok(permit) = app.history_gate[usize::from(full)].clone().try_acquire_owned() else {
        return (StatusCode::SERVICE_UNAVAILABLE, "too many history queries in flight, try again")
            .into_response();
    };
    let hours = w.hours.clamp(1, if full { ADMIN_HOURS } else { PUBLIC_HOURS });
    let since = clock::now() - hours * 3_600;
    let step = sample_step(hours, w.points);
    let Some((want_metrics, want_ping)) = wanted(w.series.as_deref()) else {
        return (StatusCode::BAD_REQUEST, "series must be metrics or ping").into_response();
    };
    // Off the runtime, for the reason given in `db_stats`: this reads every
    // probe result the node has retained within the window and can occupy a
    // reader-pool slot for the duration. That route is behind `Admin` and cheaper
    // than this one, which anyone can reach.
    //
    // It is also what makes the gate above effective: the permit moves into the
    // blocking closure, so it is released when the scan ends rather than when the
    // handler is dropped. A caller that disconnects mid-scan cannot hand its slot
    // to the next request while its query is still occupying a blocking thread.
    let query_app = app.clone();
    let built = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        // Probe names accompany the samples they label, so the page needs no
        // second request. Names only: targets and assignments remain behind
        // `Admin`. Skipped when probes were not requested, since the resources tab
        // has nothing to label and this still costs a reader-pool query.
        let (probes, intervals) = if want_ping {
            query_app.db.ping_task_names(id).unwrap_or_else(|_| (json!({}), json!({})))
        } else {
            (json!({}), json!({}))
        };
        let metrics = if want_metrics { query_app.db.metrics(id, since, step)? } else { vec![] };
        // `loss` is per probe across the whole window, alongside the per-bucket
        // `loss` on the rows. Both are required and neither replaces the other:
        // the row figure is what a tooltip reads, while the window figure is the
        // only one that can be accurate, since the denominators it divides by are
        // gone by the time the rows are built. Additive, so a theme unaware of it
        // continues to work.
        let (ping, loss) =
            if want_ping { query_app.db.ping_records(id, since, step)? } else { (vec![], json!({})) };
        anyhow::Ok(json!({
            "metrics": metrics, "ping": ping, "probes": probes, "intervals": intervals, "loss": loss
        }))
    })
    .await;
    match built.map_err(|e| anyhow::anyhow!(e)).and_then(|r| r) {
        Ok(body) => Json(body).into_response(),
        Err(e) => fail(e),
    }
}

/// Widest history window each audience may request.
///
/// The thinning below bounds the response, not the scan behind it: `hours=2160`
/// returns 320 rows after reading every probe result the node has retained. At a
/// month of retention that measured 224 ms of analytical work, growing with
/// `retention_days` and competing for the bounded reader pool plus CPU/memory
/// bandwidth.
///
/// The public ceiling is a week because that is the widest chart the themes
/// draw. The signed-in operator may query the year of hourly history.
const PUBLIC_HOURS: i64 = 24 * 7;
const ADMIN_HOURS: i64 = 24 * 365;

/// Seconds between the samples a window is drawn from.
///
/// Thinning exists for what the screen cannot draw rather than as a convention:
/// where the samples fit, every one is sent. A chart of a hundred points reads
/// as a hundred samples taken, which for a probe is a claim about the network.
/// Whole minutes, matching the grid the metric rows sit on.
///
/// `points` is what the caller reports it can draw, and can only lower the
/// budget: `SAMPLES` is the hub's ceiling rather than the caller's, set at a day
/// of minutes so the widest charted probe window returns intact.
// ponytail: the budget is per series, so a response is SAMPLES × (1 + probes) --
// bounded by how many probes the admin created, not by the caller. Four probes
// at a day is ~90 kB gzipped; if that list ever grows long, scale SAMPLES by
// the probe count.
fn sample_step(hours: i64, points: Option<i64>) -> i64 {
    const SAMPLES: i64 = 1_440;
    let budget = points.unwrap_or(SAMPLES).clamp(60, SAMPLES);
    // Rounded up, or the budget would not be one: a window that does not divide
    // evenly would keep the finer step and exceed it. `i64::div_ceil` is still
    // unstable, and both operands are positive here.
    60 * ((hours * 60 + budget - 1) / budget).max(1)
}

/// Guards a per-node read: the panel sees everything, while the public page sees
/// only nodes explicitly published. `full` is the caller's own `authed`, passed
/// in because the handler also needs it for the window ceiling.
fn readable(app: &App, full: bool, id: i64) -> bool {
    full || (app.public_page() && app.db.node(id).ok().flatten().is_some_and(|n| n.public))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::tests::{app, node};
    use crate::auth::{random_token, sha256};
    use crate::db::PingTask;
    use axum::http::header;
    use serde_json::Value;

    /// A probe assigned to `nodes`. The window query draws only a node's current
    /// assignments, so a fixture holding ping records requires one.
    fn task(app: &App, nodes: Vec<i64>) -> i64 {
        app.db
            .save_ping_task(&PingTask {
                id: 0,
                name: "probe".into(),
                target: "1.1.1.1:443".into(),
                interval: 60,
                nodes,
            })
            .unwrap()
    }

    #[test]
    fn an_unknown_series_is_refused_rather_than_answered_empty() {
        assert_eq!(wanted(None), Some((true, true)));
        assert_eq!(wanted(Some("metrics")), Some((true, false)));
        assert_eq!(wanted(Some("ping")), Some((false, true)));
        for unknown in ["Metrics", "cpu", "", "metrics,ping"] {
            assert_eq!(wanted(Some(unknown)), None, "{unknown:?}");
        }
    }

    /// A chart request costs roughly the same whatever it spans. This path
    /// requires no session, so an unbounded window would let any caller force
    /// unnecessarily wide storage scans and megabytes of JSON construction.
    #[test]
    fn a_history_window_costs_the_same_however_wide_it_is() {
        let app = app();
        let id = node(&app, "n", true);
        let now = clock::now();
        // Two days of history at the rate the hub writes it. Two probes, because
        // the budget is per series and a single-probe fixture would conceal that.
        //
        // ponytail: two days rather than a month. What the budget bounds is the
        // step, not the window, and the assertions below are about rows returned
        // for a window rather than about how much history exists; the fixture only
        // has to be longer than the widest window that divides evenly.
        const PROBES: i64 = 2;
        let tasks: Vec<String> = (0..PROBES).map(|_| task(&app, vec![id]).to_string()).collect();
        // In one statement each: the assertions are about reading, and 8,640
        // single-row commits made this the slowest test by minutes.
        app.db
            .exec(&format!(
                "INSERT INTO metric (node_id, ts, cpu, mem_used, swap_used, disk_used, net_rx, net_tx, tcp, udp, procs)
                   SELECT {id}, {now} - i * 60, 1.0, 0, 0, 0, 0, 0, 0, 0, 0 FROM range(2 * 1440) t(i);
                 INSERT INTO ping_record (node_id, task_id, ts, latency)
                   SELECT {id}, task, {now} - i * 20, 42 FROM range(2 * 1440) t(i), unnest([{}]) p(task);",
                tasks.join(",")
            ))
            .unwrap();

        // Including windows that do not divide evenly, which are where a step
        // rounded the wrong way overruns.
        for hours in [1, 6, 13, 23, 24, 168, 2_160] {
            let step = sample_step(hours, None);
            let since = now - hours * 3_600;
            let metrics = app.db.metrics(id, since, step).unwrap();
            let (ping, _) = app.db.ping_records(id, since, step).unwrap();
            // Against the budget itself rather than whatever the step produced:
            // derived from the step, this would only demonstrate that division
            // works. One bucket of slack, as the window rarely divides evenly.
            let cap = 1_441;
            assert!(metrics.len() <= cap, "{hours}h returned {} metric rows", metrics.len());
            assert!(
                ping.len() <= cap * PROBES as usize,
                "{hours}h returned {} ping rows for {PROBES} probes",
                ping.len()
            );
            // Thinned, but neither empty nor reaching outside the window.
            assert!(!metrics.is_empty() && !ping.is_empty(), "{hours}h returned nothing");
            // A bucket the window opens partway through begins before it.
            assert!(
                metrics.iter().all(|m| m["ts"].as_i64().unwrap() >= since - step),
                "{hours}h reached back too far"
            );
        }
        // The widest window costs no more than a narrow one: unthinned, the
        // fixture's 2,880 minutes are what a ninety-day window would try to draw.
        assert!(app.db.metrics(id, now - 2_160 * 3_600, sample_step(2_160, None)).unwrap().len() <= 1_441);

        // A day returns every minute it holds: thinning exists only for what the
        // screen cannot draw.
        assert_eq!(sample_step(24, Some(2_000)), 60, "a day of minutes fits under the ceiling");
        assert_eq!(sample_step(6, Some(2_000)), 60, "and so does six hours");

        // A caller may request less than the budget, never more: the ceiling
        // belongs to the hub, since this path takes no credentials.
        assert!(sample_step(24, Some(390)) > sample_step(24, None));
        assert_eq!(sample_step(24, Some(100_000)), sample_step(24, None));
        assert_eq!(sample_step(24, Some(0)), sample_step(24, Some(60)));

        // Requesting one half leaves the other empty rather than sending it: on
        // the day window that half was two thirds of the response.
        let series = |q: &str| serde_urlencoded::from_str::<Window>(q).unwrap().series;
        assert_eq!(series("hours=24&series=ping").as_deref(), Some("ping"));
        assert!(series("hours=24").is_none(), "no series means both, which is what curl gets");
    }

    /// What a thinned bucket may return. Keeping one row and discarding the rest
    /// made the seven-day chart integrate to twice the traffic the minutes hold,
    /// and drew a probe losing half its packets as an unbroken line.
    #[test]
    fn a_thinned_bucket_answers_with_its_mean_and_says_what_it_lost() {
        let app = app();
        let id = node(&app, "n", true);
        // Anchored on a bucket boundary, one whole bucket in the past. Anchored on
        // `now`, the rows would straddle the boundary depending on the second the
        // suite runs at.
        let base = clock::now() / 120 * 120 - 120;
        // One bucket: a quiet minute and a busy one, then a probe that answered
        // once and timed out three times.
        app.db.insert_metric(id, base + 10, &json!({"cpu": 0.0, "net_rx": 0})).unwrap();
        app.db.insert_metric(id, base + 70, &json!({"cpu": 40.0, "net_rx": 1_000})).unwrap();
        for _ in 0..3 {
            task(&app, vec![id]);
        }
        for (i, latency) in [30, -1, -1, -1].into_iter().enumerate() {
            app.db.insert_ping(id, 1, base + 10 + i as i64 * 20, latency).unwrap();
        }
        // A second probe that never answered, and a third that answered cleanly.
        app.db.insert_ping(id, 2, base + 10, -1).unwrap();
        app.db.insert_ping(id, 3, base + 10, 12).unwrap();

        let m = &app.db.metrics(id, base, 120).unwrap()[0];
        assert_eq!(m["cpu"], 20.0, "the bucket is its mean, not one row of it");
        assert_eq!(m["net_rx"], 500);
        assert_eq!(m["ts"], base, "stamped with the bucket, so every series shares a grid");

        // Keyed by task rather than index: the rows share a timestamp, so
        // their relative order within the timestamp is not part of the contract.
        let (rows, window_loss) = app.db.ping_records(id, base, 120).unwrap();
        let probe = |task: i64| {
            rows.iter().find(|r| r["task_id"] == task).unwrap_or_else(|| panic!("no probe {task}"))
        };
        assert_eq!(probe(1)["latency"], 30, "the median of what answered, not of the timeouts");
        assert_eq!(probe(1)["loss"], 75);
        assert_eq!(probe(2)["latency"], json!(null), "a bucket that was all timeout has no latency");
        assert_eq!(probe(2)["loss"], 100);
        // One answer, so there is nothing for a band to span.
        assert!(probe(1).get("band").is_none(), "{:?}", probe(1));
        // A clean bucket carries no loss key, which is why the percentage rounds
        // up: the key's absence denotes no loss, so no loss must be the only way
        // to produce it.
        assert!(probe(3).get("loss").is_none(), "{:?}", probe(3));
        // Each probe has one bucket here, so the window and bucket figures agree
        // -- precisely the fixture shape that concealed the difference between
        // them. The test below separates the two.
        assert_eq!(window_loss["2"], 100.0);
        assert!(window_loss.get("3").is_none(), "a probe that lost nothing is left out");

        // One timeout in a bucket too large for it to reach a whole percent:
        // truncating would report the same as a clean bucket.
        let wide = node(&app, "wide", true);
        let wide_probe = task(&app, vec![wide]);
        let wide_base = base / 180 * 180;
        for i in 0..180 {
            app.db.insert_ping(wide, wide_probe, wide_base + i, if i == 0 { -1 } else { 20 }).unwrap();
        }
        let (rows, _) = app.db.ping_records(wide, wide_base, 180).unwrap();
        assert_eq!(rows.len(), 1, "the fixture has to be one bucket for this to mean anything");
        let row = &rows[0];
        assert_eq!(row["loss"], 1, "a bucket that lost one of 180 has not lost none");

        // What the band conveys: the median reading and the two extremes the
        // bucket reached. Drawing 20 alone would render a 40 ms swing as a flat
        // point.
        let jitter = node(&app, "jitter", true);
        let jitter_probe = task(&app, vec![jitter]);
        for (i, latency) in [10, 20, 50, 20, 20].into_iter().enumerate() {
            app.db.insert_ping(jitter, jitter_probe, wide_base + i as i64, latency).unwrap();
        }
        let row = &app.db.ping_records(jitter, wide_base, 180).unwrap().0[0];
        assert_eq!(row["latency"], 20, "the middle answer, not the mean of 24");
        assert_eq!(row["band"], json!([10, 50]));

        // An even count has no single middle value, so it is the mean of the two
        // straddling it. Every neighbouring pair differs, so selecting one rank
        // either way would yield 20 or 30 rather than 25.
        let even = node(&app, "even", true);
        let even_probe = task(&app, vec![even]);
        for (i, latency) in [40, 10, 30, 20].into_iter().enumerate() {
            app.db.insert_ping(even, even_probe, wide_base + i as i64, latency).unwrap();
        }
        assert_eq!(app.db.ping_records(even, wide_base, 180).unwrap().0[0]["latency"], 25);
    }

    /// What a window lost is the proportion of its samples lost, and only the hub
    /// can determine it: `close_bucket` divides within each bucket and keeps the
    /// quotient, so the denominators are gone by the time a reader sees the rows.
    /// Averaging the bucket percentages would weight a bucket holding one sample
    /// equally with one holding twelve, and unequal buckets are the ordinary case
    /// rather than an edge one. The window's first and last are partial by
    /// construction, and a probe that starts, stops, loses its node or skips a
    /// round on a slow resolver produces more.
    #[test]
    fn a_probe_reports_the_share_of_the_window_it_lost_not_the_mean_of_its_buckets() {
        let app = app();
        let id = node(&app, "n", true);
        let probe = task(&app, vec![id]);
        let base = clock::now() / 60 * 60 - 120;
        // A full minute at five seconds per round with no loss, then a minute
        // holding one sample, which was lost, before the probe stopped.
        for i in 0..12 {
            app.db.insert_ping(id, probe, base + i * 5, 20).unwrap();
        }
        app.db.insert_ping(id, probe, base + 60, -1).unwrap();

        let (rows, loss) = app.db.ping_records(id, base, 60).unwrap();
        let per_bucket: Vec<i64> = rows.iter().map(|r| r["loss"].as_i64().unwrap_or(0)).collect();
        assert_eq!(per_bucket, vec![0, 100], "the buckets are right about themselves");

        // Their mean is 50%, while one round of thirteen did not answer.
        let window = loss.get(probe.to_string()).and_then(|v| v.as_f64()).expect("this probe lost one");
        assert!((window - 100.0 / 13.0).abs() < 1e-9, "{window}");
        assert!(window < 8.0, "the window lost {window}%, not the 50% its buckets average to");
    }

    /// `PUBLIC_HOURS` bounds one window; this bounds how many are built
    /// concurrently. History reads use the bounded DuckDB reader pool, while
    /// this outer gate keeps anonymous callers from turning expensive scans into
    /// an unbounded CPU/memory-bandwidth backlog.
    #[tokio::test]
    async fn history_queries_past_the_gate_are_refused_rather_than_queued() {
        let app = std::sync::Arc::new(app());
        app.db.set("public_page", "on").unwrap();
        let id = node(&app, "n", true);
        let ask = || {
            metrics(
                State(app.clone()),
                HeaderMap::new(),
                Path(id),
                Query(Window { hours: 1, points: None, series: None }),
            )
        };

        let fill = || -> Vec<_> {
            (0..HISTORY_SLOTS).map(|_| app.history_gate[0].try_acquire().expect("up to the limit")).collect()
        };
        let held = fill();
        assert_eq!(ask().await.status(), StatusCode::SERVICE_UNAVAILABLE);
        drop(held);
        assert_eq!(ask().await.status(), StatusCode::OK, "a finished query gives its slot back");

        // An unauthorised caller is told so rather than asked to retry later: the
        // gate sits behind the visibility check deliberately.
        app.db.set("public_page", "off").unwrap();
        let held = fill();
        assert_eq!(ask().await.status(), StatusCode::UNAUTHORIZED);
        drop(held);
    }

    /// The anonymous status page cannot spend the operator's history budget: the
    /// two audiences draw on separate pools, as they already do for live stream
    /// seats.
    #[tokio::test]
    async fn a_saturated_public_page_still_leaves_the_operator_a_history_slot() {
        let app = std::sync::Arc::new(app());
        app.db.set("public_page", "on").unwrap();
        let id = node(&app, "n", true);
        let token = random_token();
        app.db.create_session(&sha256(&token), clock::now() + 3_600).unwrap();
        let signed_in =
            HeaderMap::from_iter([(header::COOKIE, format!("monitor_session={token}").parse().unwrap())]);

        let held: Vec<_> =
            (0..HISTORY_SLOTS).map(|_| app.history_gate[0].try_acquire().expect("up to the limit")).collect();
        let anonymous = metrics(
            State(app.clone()),
            HeaderMap::new(),
            Path(id),
            Query(Window { hours: 1, points: None, series: None }),
        );
        assert_eq!(anonymous.await.status(), StatusCode::SERVICE_UNAVAILABLE);

        let operator = metrics(
            State(app.clone()),
            signed_in,
            Path(id),
            Query(Window { hours: 1, points: None, series: None }),
        );
        assert_eq!(operator.await.status(), StatusCode::OK, "the operator keeps their own slots");
        drop(held);
    }

    /// A caller that disconnects mid-scan drops the handler, not the blocking
    /// query it started. The slot must follow the query: otherwise anonymous
    /// clients could open and abandon requests until every blocking thread was
    /// scanning, each one admitted against a permit already handed back.
    #[tokio::test]
    async fn an_abandoned_history_query_keeps_its_slot_until_the_scan_ends() {
        let app = std::sync::Arc::new(app());
        app.db.set("public_page", "on").unwrap();
        let id = node(&app, "n", true);
        let release = app.db.hold_readers();
        let ask = metrics(
            State(app.clone()),
            HeaderMap::new(),
            Path(id),
            Query(Window { hours: 1, points: None, series: Some("metrics".into()) }),
        );
        // The handler is admitted, hands the scan to the blocking pool and waits;
        // giving up on it drops the future the way a closed connection does.
        let abandoned = tokio::time::timeout(std::time::Duration::from_millis(200), ask).await;
        assert!(abandoned.is_err(), "the scan is parked behind the held readers");
        assert_eq!(
            app.history_gate[0].available_permits(),
            HISTORY_SLOTS - 1,
            "the scan is still running, so its slot is still taken"
        );

        drop(release);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while app.history_gate[0].available_permits() < HISTORY_SLOTS {
            assert!(std::time::Instant::now() < deadline, "the finished scan returns its slot");
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }

    #[test]
    fn per_node_reads_follow_the_public_flag_and_the_public_page_switch() {
        let app = app();
        app.db.set("public_page", "on").unwrap();
        let open = node(&app, "open", true);
        let hidden = node(&app, "hidden", false);

        assert!(readable(&app, false, open), "a published node is readable by anyone");
        assert!(!readable(&app, false, hidden), "a private node is not");
        assert!(!readable(&app, false, 9999), "an unknown id is not");
        assert!(readable(&app, true, hidden), "the panel sees a private node");

        // Switching the public page off closes even a published node.
        app.db.set("public_page", "off").unwrap();
        assert!(!readable(&app, false, open));
        assert!(readable(&app, true, open), "and never closes it for the panel");
    }

    /// The window ceiling is a scan bound rather than a response bound: the
    /// thinning already limits the row count, while a quarter-year still reads
    /// every row behind it and consumes analytical reader/CPU bandwidth.
    #[tokio::test]
    async fn an_anonymous_history_window_stops_at_a_week() {
        let app = std::sync::Arc::new(app());
        app.db.set("public_page", "on").unwrap();
        let id = node(&app, "n", true);
        let now = clock::now();
        // One sample per day for a month, so a row's presence identifies its
        // window. The minute of slack keeps day seven clear of the 168-hour cutoff:
        // exactly on the boundary, a second elapsing between these inserts and the
        // query below would drop it and leave the count one short.
        for day in 0..30 {
            app.db.insert_metric(id, now - day * 86_400 + 60, &json!({"cpu": 1.0})).unwrap();
        }
        let ask = |hours| {
            let query = format!("hours={hours}&series=metrics");
            metrics(
                State(app.clone()),
                HeaderMap::new(),
                Path(id),
                Query(serde_urlencoded::from_str::<Window>(&query).unwrap()),
            )
        };
        let rows =
            |body: &str| serde_json::from_str::<Value>(body).unwrap()["metrics"].as_array().unwrap().len();

        let week = axum::body::to_bytes(ask(168).await.into_body(), usize::MAX).await.unwrap();
        assert_eq!(rows(std::str::from_utf8(&week).unwrap()), 8, "a week reaches back seven days");

        // Requesting the quarter year formerly available to an anonymous caller
        // returns the week: the extra rows exist, and reading them is the cost.
        let quarter = axum::body::to_bytes(ask(2_160).await.into_body(), usize::MAX).await.unwrap();
        assert_eq!(quarter, week, "an anonymous window past a week is clamped to one");
    }
}
