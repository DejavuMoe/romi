//! Node list and node management routes.

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::agent_ws::Agent;
use crate::auth::{authed, random_token};
use crate::db::{Node, NodePatch, Traffic, TrafficPatch};
use crate::{App, Shared};

use super::{
    bad, fail, invalidate_snapshot, live_snapshot, provisioning_allowed, storage, Admin, PROVISIONING_DENIED,
};

// ---- read paths, shared between the panel and the public page ----

/// Everything a report may expose under `metrics` on the public page: the agent
/// contract minus the raw kernel counters, which are a wire-protocol detail
/// disclosing a machine's entire lifetime traffic, plus the four figures the hub
/// folds in itself. The panel sees the report as it arrived.
pub(crate) const PUBLIC_METRICS: [&str; 25] = [
    "zram_used",
    "zram_total",
    "swap_disk_used",
    "swap_disk_total",
    "swapfile_used",
    "swap_partition_used",
    "zram_devices",
    "uptime",
    "cpu",
    "load",
    "mem_total",
    "mem_used",
    "swap_total",
    "swap_used",
    "disk_total",
    "disk_used",
    "net_rx",
    "net_tx",
    "tcp",
    "udp",
    "procs",
    "total_rx",
    "total_tx",
    "month_rx",
    "month_tx",
];

/// One node as the UI consumes it: stored config, live metrics and the hub's
/// accumulated traffic in a single object.
fn node_view(node: &Node, current: Option<&Agent>, traffic: &Traffic, full: bool) -> Value {
    // One lock and one clone per connected node. The rest of this view is built
    // without touching the per-session report lock.
    let snapshot = current.map(|agent| agent.snapshot());
    let live_metrics = snapshot.as_ref().map(|(metrics, _)| metrics);
    // The three capacities arrive twice: once in `Facts`, sent at the handshake
    // and stored, and again in every `Metrics`. A machine that gains a disk while
    // the agent is running -- the agent re-reads its mount table every sample so
    // that it appears -- then has a stored figure that is stale until the next
    // reconnect, possibly days away. Using the report while a node is connected
    // keeps every consumer of this view on one number: the card reads the live
    // metrics and the detail page reads these, and they previously showed the
    // same machine two different capacities. Offline, the stored figure is all
    // there is. No floor is applied: a host whose swap has just been disabled
    // reports zero and means it. A node connected but not yet reporting holds
    // `Null`, where `get` returns nothing and the stored figure stands.
    let live = |key: &str, stored: i64| {
        live_metrics.and_then(|m| m.get(key).and_then(serde_json::Value::as_i64)).unwrap_or(stored)
    };
    let mut view = json!({
        "id": node.id,
        "name": node.name,
        // A country rather than an address: it indicates which region a node sits
        // in, which is what a status page conveys, without locating it. The
        // address it was derived from remains behind the panel.
        "country": node.country,
        "sort": node.sort,
        "priority": node.priority,
        "traffic_unit": node.traffic_unit,
        "bandwidth_up": node.bandwidth_up,
        "bandwidth_down": node.bandwidth_down,
        "has_ipv4": node.has_ipv4,
        "has_ipv6": node.has_ipv6,
        "online_since": node.online_since,
        "public": node.public,
        "online": current.is_some(),
        // The live entry while connected, the stored one afterwards. Zero means
        // connected but not yet reporting, which is not a timestamp, so it falls
        // back to the stored value and "offline since" survives the gap.
        "last_seen": snapshot.as_ref().map(|(_, seen)| *seen).filter(|t| *t > 0).unwrap_or(node.last_seen),
        "metrics": snapshot.as_ref().map(|(metrics, _)| metrics.clone()).unwrap_or(Value::Null),
        "os": node.os,
        "kernel": node.kernel,
        "arch": node.arch,
        "virt": node.virt,
        "cpu_name": node.cpu_name,
        "cpu_cores": node.cpu_cores,
        "mem_total": live("mem_total", node.mem_total),
        "swap_total": live("swap_total", node.swap_total),
        "disk_total": live("disk_total", node.disk_total),
        "agent_version": node.agent_version,
        "price": node.price,
        "currency": node.currency,
        "billing_cycle": node.billing_cycle,
        "expires_at": node.expires_at,
        "traffic_limit": node.traffic_limit,
        "traffic_mode": node.traffic_mode,
        "traffic_reset_day": node.traffic_reset_day,
        "total_rx": traffic.total_rx,
        "total_tx": traffic.total_tx,
        "month_rx": traffic.month_rx,
        "month_tx": traffic.month_tx,
        "month_start": traffic.month_start,
        // Of the same nature as the month and lifetime figures beside it, which
        // the public page already shows, so this one is public as well.
        "day_rx": traffic.day_rx,
        "day_tx": traffic.day_tx,
    });
    // An allowlist rather than a denylist: the agent ships from its own
    // repository, so a field added there would otherwise reach visitors the day
    // it is released, and wire-protocol fields (`boot_id`, raw kernel byte
    // counters) never belong in browser frames or deltas for either audience.
    if let Some(m) = view["metrics"].as_object_mut() {
        m.retain(|k, _| PUBLIC_METRICS.contains(&k.as_str()));
    }
    // Private fields stay in the panel; credentials are absent from both views.
    if full {
        view["created_at"] = json!(node.created_at);
        view["hostname"] = json!(node.hostname);
        view["ip"] = json!(node.ip);
        view["ipv4"] = json!(node.ipv4);
        view["ipv6"] = json!(node.ipv6);
        view["remark"] = json!(node.remark);
        view["notify"] = json!(node.notify);
    }
    view
}

pub(super) fn visible_nodes(app: &App, full: bool) -> Result<Vec<Value>, anyhow::Error> {
    // One traffic query and one lock for the whole list, since this is what every
    // visitor to the public page loads.
    let nodes = app.db.nodes()?;
    let traffic = app.db.all_traffic();
    // Clone the handles under the map lock and release it before taking any
    // per-session report lock: report state and map mutation must never wait in
    // opposite orders.
    let connected: std::collections::HashMap<i64, std::sync::Arc<Agent>> = {
        let agents = app.agents.read().unwrap_or_else(|e| e.into_inner());
        agents.iter().map(|(&id, agent)| (id, agent.clone())).collect()
    };
    let none = Traffic::default();
    // One setting for every row: read once, not once per node.
    let grace = app.db.get("online_grace_minutes").and_then(|v| v.parse::<i64>().ok()).unwrap_or(5);
    Ok(nodes
        .iter()
        .filter(|n| full || n.public)
        .map(|n| {
            let current = connected.get(&n.id).map(std::sync::Arc::as_ref);
            let mut view = node_view(n, current, traffic.get(&n.id).unwrap_or(&none), full);
            view["online_grace_minutes"] = json!(grace);
            view
        })
        .collect())
}

pub async fn nodes(State(app): State<Shared>, headers: HeaderMap) -> Response {
    let full = authed(&app, &headers);
    if !full && !app.public_page() {
        return (StatusCode::UNAUTHORIZED, "sign-in required").into_response();
    }
    // The same rendered frame the browser streams receive, for the same reason:
    // otherwise every visitor would rebuild every node's row from storage and
    // the current per-agent session state.
    ([(axum::http::header::CONTENT_TYPE, "application/json")], live_snapshot(&app, full).as_str().to_owned())
        .into_response()
}

// ---- panel write paths ----

/// Range and sign limits every stored node must satisfy, or the reason it does
/// not. Shared because both writers must enforce them: the create path formerly
/// accepted a whole `Node` unchecked, leaving the values the update path refuses
/// reachable by another route, and an out-of-range reset day remained harmless
/// only because `period_start` clamps what it reads.
fn valid_expiry(value: &str) -> bool {
    // The parser is lenient about padding, signs and white space; only the
    // canonical spelling of the date it read is accepted.
    value
        .parse::<crate::clock::Date>()
        .is_ok_and(|date| value.len() == 10 && !value.starts_with("0000") && date.to_string() == value)
}

/// The billing cycles the hourly renewal understands. Anything else would be
/// stored, shown back by the panel, and silently never renew.
fn valid_cycle(cycle: &str) -> bool {
    matches!(cycle, "monthly" | "quarterly" | "semiannual" | "yearly" | "biennial" | "triennial" | "once")
}

fn node_limits(reset_day: Option<u32>, price: Option<f64>, limit: Option<i64>) -> Option<&'static str> {
    if reset_day.is_some_and(|d| !(1..=31).contains(&d)) {
        return Some("reset day must be from 1 to 31");
    }
    if price.is_some_and(|v| !v.is_finite() || v < 0.0) || limit.is_some_and(|v| v < 0) {
        return Some("price and traffic limit must be non-negative");
    }
    None
}

fn metadata_error(priority: Option<i64>, up: Option<f64>, down: Option<f64>) -> Option<&'static str> {
    if priority.is_some_and(|v| !(0..=999999).contains(&v)) {
        return Some("priority must be an integer from 0 to 999999");
    }
    if [up, down].into_iter().flatten().any(|v| !v.is_finite() || !(0.0..=1_000_000.0).contains(&v)) {
        return Some("bandwidth must be from 0 to 1000000 Mbps");
    }
    None
}

pub async fn create_node(
    _: Admin,
    State(app): State<Shared>,
    headers: HeaderMap,
    body: Result<Json<Node>, JsonRejection>,
) -> Response {
    if !provisioning_allowed(&app, &headers) {
        return (StatusCode::FORBIDDEN, PROVISIONING_DENIED).into_response();
    }
    let Ok(Json(mut node)) = body else { return bad("invalid node") };
    if node.name.trim().is_empty() {
        return bad("name is required");
    }
    if let Some(message) =
        node_limits(Some(node.traffic_reset_day), Some(node.price), Some(node.traffic_limit))
    {
        return bad(message);
    }
    if let Some(message) =
        metadata_error(Some(node.priority), Some(node.bandwidth_up), Some(node.bandwidth_down))
    {
        return bad(message);
    }
    if !matches!(node.traffic_unit.as_str(), "GB" | "TB") {
        return bad("invalid traffic unit");
    }
    if !valid_cycle(&node.billing_cycle) {
        return bad("invalid billing cycle");
    }
    if node.expires_at.as_deref().is_some_and(|date| !valid_expiry(date)) {
        return bad("expiry must be a valid YYYY-MM-DD date");
    }
    node.name = node.name.trim().to_owned();
    let token = random_token();
    let issued = token.clone();
    match storage(&app, move |db| db.create_node(&node, &issued)).await {
        // Reveal once. Neither the raw token nor its hash belongs in node views.
        Ok(id) => {
            invalidate_snapshot(&app);
            ([(axum::http::header::CACHE_CONTROL, "no-store")], Json(json!({"id": id, "token": token})))
                .into_response()
        }
        Err(e) => fail(e),
    }
}

pub async fn update_node(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
    body: Result<Json<NodePatch>, JsonRejection>,
) -> Response {
    let Ok(Json(mut node)) = body else { return bad("invalid node") };
    if let Some(name) = &mut node.name {
        *name = name.trim().to_owned();
        if name.is_empty() {
            return bad("name is required");
        }
    }
    if let Some(message) = node_limits(node.traffic_reset_day, node.price, node.traffic_limit) {
        return bad(message);
    }
    if node.expires_at.as_ref().and_then(|value| value.as_deref()).is_some_and(|date| !valid_expiry(date)) {
        return bad("expiry must be a valid YYYY-MM-DD date");
    }
    if node.traffic_unit.as_deref().is_some_and(|s| !matches!(s, "GB" | "TB")) {
        return bad("invalid traffic unit");
    }
    if node.billing_cycle.as_deref().is_some_and(|cycle| !valid_cycle(cycle)) {
        return bad("invalid billing cycle");
    }
    if let Some(message) = metadata_error(node.priority, node.bandwidth_up, node.bandwidth_down) {
        return bad(message);
    }
    match storage(&app, move |db| db.update_node(id, &node)).await {
        Ok(true) => {
            invalidate_snapshot(&app);
            Json(json!({"ok": true})).into_response()
        }
        // Reported, not swallowed: a panel editing a node another tab deleted
        // would otherwise say "已保存" for a change that went nowhere.
        Ok(false) => (StatusCode::NOT_FOUND, "no such node").into_response(),
        Err(e) => fail(e),
    }
}

#[derive(Deserialize)]
pub struct NodeOrder {
    ids: Vec<i64>,
}

/// The list must name every node exactly once, checked inside the transaction
/// that renumbers rather than here: re-reading the node list first would only
/// race the write it guards.
pub async fn reorder_nodes(_: Admin, State(app): State<Shared>, Json(order): Json<NodeOrder>) -> Response {
    match storage(&app, move |db| db.reorder_nodes(&order.ids)).await {
        Ok(()) => {
            invalidate_snapshot(&app);
            Json(json!({"ok": true})).into_response()
        }
        // Every failure here indicates a malformed list from the caller.
        Err(e) => bad(&e.to_string()),
    }
}

pub async fn delete_node(_: Admin, State(app): State<Shared>, Path(id): Path<i64>) -> Response {
    // The token is checked only at the handshake, so deleting the row does not
    // end a connection already open on it; retiring the session does. The agent
    // must not keep reporting under an id, and a report already in flight must
    // not land after the delete. `retire_node_then` waits out the in-flight
    // report and holds its state lock across the database delete; the helper's
    // admin gate also serializes this against activation and token rotation.
    let owner = app.clone();
    let result =
        storage(&app, move |db| crate::agent_ws::retire_node_then(&owner, id, || db.delete_node(id))).await;
    match result {
        Ok(()) => {
            invalidate_snapshot(&app);
            Json(json!({"ok": true})).into_response()
        }
        Err(e) => fail(e),
    }
}

/// Issues a fresh token, invalidating the old one immediately.
///
/// Always an explicit action: rotate a token believed to have leaked, then
/// reinstall the agent. Reading the install command does not pass through here.
///
/// Behind the same https-domain entry check as creating a node, and for the same
/// reason: this hands back a long-lived node credential in the response body, so
/// an operator who reached the panel over plain http would put it on the wire in
/// clear. Creating a node was gated from the start; this route returns the same
/// kind of secret and was not.
pub async fn reset_token(
    _: Admin,
    State(app): State<Shared>,
    headers: HeaderMap,
    Path(id): Path<i64>,
) -> Response {
    if !provisioning_allowed(&app, &headers) {
        return (StatusCode::FORBIDDEN, PROVISIONING_DENIED).into_response();
    }
    let token = random_token();
    let issued = token.clone();
    let exists = storage(&app, move |db| Ok(db.node(id)?.is_some())).await.unwrap_or(false);
    if !exists {
        return (StatusCode::NOT_FOUND, "no such node").into_response();
    }
    // The admin gate in `retire_node_then` serializes this rotation against
    // activation, so an upgrade that checked the old token cannot install a
    // session between the token change and the session retirement.
    let owner = app.clone();
    let result = storage(&app, move |db| {
        crate::agent_ws::retire_node_then(&owner, id, || db.reset_token(id, &issued))
    })
    .await;
    invalidate_snapshot(&app);
    match result {
        Ok(()) => {
            ([(axum::http::header::CACHE_CONTROL, "no-store")], Json(json!({"token": token}))).into_response()
        }
        Err(e) => fail(e),
    }
}

pub async fn patch_traffic(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
    Json(p): Json<TrafficPatch>,
) -> Response {
    if [p.total_rx, p.total_tx, p.month_rx, p.month_tx].into_iter().flatten().any(|v| v < 0) {
        return bad("traffic must be non-negative");
    }
    match storage(&app, move |db| db.set_traffic(id, &p)).await {
        Ok(true) => {
            invalidate_snapshot(&app);
            Json(json!({"ok": true})).into_response()
        }
        Ok(false) => (StatusCode::NOT_FOUND, "no such node").into_response(),
        Err(e) => fail(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::tests::{app, domain_headers, node};
    use crate::clock;
    use axum::http::header;

    #[test]
    fn v7_metadata_bounds_reject_invalid_priority_and_bandwidth() {
        assert!(valid_expiry("2024-02-29"));
        for date in ["2023-02-29", "2024-2-01", "0000-01-01", ""] {
            assert!(!valid_expiry(date));
        }
        // The rule as it was first written, against chrono: every candidate
        // must be judged the same way.
        let reference = |value: &str| {
            chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d").is_ok_and(|date| {
                value.len() == 10
                    && !value.starts_with("0000")
                    && date.format("%Y-%m-%d").to_string() == value
            })
        };
        let years = ["0000", "0001", "0999", "1900", "2024", "2026", "9999", "+999", "-001", " 999", "20 6"];
        let parts =
            ["00", "01", "02", "09", "12", "13", "28", "29", "30", "31", "32", " 1", "1 ", "+1", "-1"];
        let mut accepted = 0;
        for year in years {
            for month in parts {
                for day in parts {
                    for separator in ["-", "/", " ", ""] {
                        let value = format!("{year}{separator}{month}{separator}{day}");
                        assert_eq!(valid_expiry(&value), reference(&value), "{value:?}");
                        accepted += usize::from(valid_expiry(&value));
                    }
                }
            }
        }
        assert!(accepted > 150, "the candidates include valid dates: {accepted}");
        for value in ["2026-12-04 ", " 2026-12-04", "2026-12-4", "2026-1-04", "+2026-12-04", "２０２６-12-04"]
        {
            assert_eq!(valid_expiry(value), reference(value), "{value:?}");
            assert!(!valid_expiry(value), "{value:?}");
        }
        assert!(metadata_error(Some(0), Some(0.0), Some(1_000_000.0)).is_none());
        assert!(metadata_error(Some(999999), None, None).is_none());
        for p in [-1, 1000000] {
            assert!(metadata_error(Some(p), None, None).is_some());
        }
        for b in [-1.0, f64::NAN, f64::INFINITY, 1_000_001.0] {
            assert!(metadata_error(None, Some(b), None).is_some());
        }
        assert!(serde_json::from_value::<NodePatch>(json!({"priority":1.5})).is_err());
    }

    /// A connected agent holding one report. The receiver is returned because
    /// dropping it closes the channel, which is the signal `reset_token` is tested
    /// for.
    fn connect(app: &App, id: i64, metrics: Value) -> tokio::sync::mpsc::Receiver<String> {
        let (tx, rx) = tokio::sync::mpsc::channel(1);
        let agent = crate::agent_ws::Agent::new(7, tx);
        {
            let mut state = agent.lock_state();
            state.metrics = metrics;
            state.last_seen = clock::now();
            agent.publish(&state);
        }
        app.agents.write().unwrap().insert(id, std::sync::Arc::new(agent));
        rx
    }

    #[test]
    fn the_public_view_hides_private_nodes_and_sensitive_fields() {
        let app = app();
        let open = node(&app, "open", true);
        node(&app, "hidden", false);
        app.db.save_facts(open, &json!({"hostname": "vps-1"}), "198.51.100.9").unwrap();

        // A live report, so the public view has metrics to strip. `hostname` is
        // what a node token in the wrong hands can insert, and what the agent
        // repository could add to the contract.
        let _held = connect(
            &app,
            open,
            json!({"boot_id": "abc", "net_rx_total": 134_000_000_000i64, "cpu": 1.0,
                   "hostname": "db-prod-01", "ip": "203.0.113.7"}),
        );

        let public = visible_nodes(&app, false).unwrap();
        assert_eq!(public.len(), 1, "a node marked private must not be listed");
        assert_eq!(public[0]["name"], "open");
        // Disclosing the token would let any visitor impersonate the node.
        for hidden in ["ip", "remark", "hostname", "token"] {
            assert!(public[0].get(hidden).is_none(), "{hidden} must not be public");
        }
        assert!(
            !serde_json::to_string(&public).unwrap().contains("token-of-open"),
            "no node's token may appear anywhere in a public payload"
        );
        // Raw kernel counters would disclose the machine's lifetime traffic, and
        // anything the contract does not name is not published at all, the report
        // coming from a machine holding one node's token.
        for hidden in ["boot_id", "net_rx_total", "net_tx_total", "hostname", "ip"] {
            assert!(public[0]["metrics"].get(hidden).is_none(), "{hidden} must not be public");
        }
        assert_eq!(public[0]["metrics"]["cpu"], 1.0, "the rest of the report still goes out");

        let admin = visible_nodes(&app, true).unwrap();
        assert_eq!(admin.len(), 2);
        for n in &admin {
            assert!(n.get("token").is_none() && n.get("token_hash").is_none());
        }
        assert!(!live_snapshot(&app, true).as_str().contains("token-of-open"));
        assert_eq!(admin[0]["ip"], "198.51.100.9");
        assert_eq!(admin[0]["remark"], "secret note");
    }

    #[tokio::test]
    async fn rotating_a_token_closes_the_session_the_old_one_opened() {
        let app = std::sync::Arc::new(app());
        let id = node(&app, "n", true);
        let mut rx = connect(&app, id, Value::Null);

        let response =
            reset_token(Admin, axum::extract::State(app.clone()), domain_headers(), Path(id)).await;
        assert_eq!(response.status(), StatusCode::OK);
        // The agent loop selects on this receiver, so a closed channel is how it
        // learns to stop. `try_recv`, because `recv().await` on a channel
        // incorrectly left open would hang the suite rather than fail it.
        assert!(
            matches!(rx.try_recv(), Err(tokio::sync::mpsc::error::TryRecvError::Disconnected)),
            "the old agent's channel must be closed"
        );
        assert!(app.agents.read().unwrap().is_empty(), "the node must read as offline at once");
    }

    /// Rotation hands back a long-lived node credential, so it is gated exactly
    /// like creating a node: an operator on a plain-http entry point would put
    /// the new token on the wire in clear.
    #[tokio::test]
    async fn rotating_a_token_requires_the_https_domain_entry() {
        let app = std::sync::Arc::new(app());
        let id = node(&app, "n", true);
        let plain = HeaderMap::from_iter([(header::HOST, "198.51.100.7:28080".parse().unwrap())]);

        let response = reset_token(Admin, axum::extract::State(app.clone()), plain, Path(id)).await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            app.db.node_by_token("token-of-n").unwrap(),
            Some(id),
            "a refused rotation must leave the existing token working"
        );
    }

    /// Deleting a node must reach the connection it opened, for the same reason
    /// rotating its token does: the allocator never reissues the deleted id, so
    /// a left-connected old machine would keep writing rows for an id that no
    /// longer exists (or, after some future schema change, for whatever row a
    /// new allocation happened to receive).
    #[tokio::test]
    async fn deleting_a_node_closes_its_session_so_the_next_id_does_not_inherit_it() {
        let app = std::sync::Arc::new(app());
        let old = node(&app, "old", true);
        let mut rx = connect(&app, old, json!({"cpu": 42.0}));

        assert_eq!(
            delete_node(Admin, axum::extract::State(app.clone()), Path(old)).await.status(),
            StatusCode::OK
        );
        assert!(
            matches!(rx.try_recv(), Err(tokio::sync::mpsc::error::TryRecvError::Disconnected)),
            "the deleted node's agent must be told to go"
        );

        // The new node receives a fresh id -- the allocator never reissues one --
        // and nothing of the old machine may accompany it either way.
        let fresh = node(&app, "fresh", true);
        assert_ne!(fresh, old, "a deleted node's id is not handed out again");
        let nodes = visible_nodes(&app, true).unwrap();
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0]["online"], json!(false), "a node nobody deployed is not online");
        assert_eq!(nodes[0]["metrics"], Value::Null, "and it has nobody else's metrics");
    }

    /// Both writers enforce the same limits. The create path formerly accepted a
    /// whole `Node` unchecked, leaving everything the update path refuses
    /// reachable by another route.
    #[tokio::test]
    async fn both_write_paths_refuse_the_same_out_of_range_values() {
        let app = std::sync::Arc::new(app());
        let id = node(&app, "n", true);
        for bad in [
            json!({"name": "x", "traffic_reset_day": 99}),
            json!({"name": "x", "price": -5.0}),
            json!({"name": "x", "traffic_limit": -1}),
        ] {
            let created = create_node(
                Admin,
                axum::extract::State(app.clone()),
                domain_headers(),
                Ok(Json(serde_json::from_value(bad.clone()).unwrap())),
            )
            .await;
            assert_eq!(created.status(), StatusCode::BAD_REQUEST, "create accepted {bad}");
            let updated = update_node(
                Admin,
                axum::extract::State(app.clone()),
                Path(id),
                Ok(Json(serde_json::from_value(bad.clone()).unwrap())),
            )
            .await;
            assert_eq!(updated.status(), StatusCode::BAD_REQUEST, "update accepted {bad}");
        }
        assert_eq!(app.db.nodes().unwrap().len(), 1, "nothing was created");
    }

    /// The panel sends only a name, and expects the node just added to appear in
    /// the frame it is already streaming.
    #[tokio::test]
    async fn a_node_added_from_the_panel_needs_only_a_name_and_shows_up_at_once() {
        let app = std::sync::Arc::new(app());
        node(&app, "existing", true);
        assert!(!live_snapshot(&app, true).as_str().contains("added"));

        let added: Node = serde_json::from_value(json!({"name": "added"})).unwrap();
        // Newly provisioned nodes use the approved public default; existing private rows are not migrated.
        assert!(added.public);
        assert_eq!(added.billing_cycle, "monthly");
        assert_eq!(added.traffic_reset_day, 1);

        let created = create_node(Admin, State(app.clone()), domain_headers(), Ok(Json(added))).await;
        assert_eq!(created.status(), StatusCode::OK);
        // Frames are cached for nearly two seconds, so without dropping the cache
        // the node just added would disappear from the list.
        assert!(live_snapshot(&app, true).as_str().contains("added"));

        // A name consisting only of spaces is refused and leaves no node behind.
        let blank = Json(serde_json::from_value::<Node>(json!({"name": "   "})).unwrap());
        let refused = create_node(Admin, State(app.clone()), domain_headers(), Ok(blank)).await;
        assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
        assert_eq!(app.db.nodes().unwrap().len(), 2);
    }

    #[test]
    fn a_node_view_carries_traffic_even_while_offline() {
        let app = app();
        let id = node(&app, "n", true);
        app.db.accumulate(id, "b", Some((100, 100))).unwrap();
        app.db.accumulate(id, "b", Some((900, 500))).unwrap();
        app.db.touch_seen(id, 1_700_000_000).unwrap();

        let view = &visible_nodes(&app, true).unwrap()[0];
        assert_eq!(view["online"], false);
        assert_eq!(view["metrics"], Value::Null);
        assert_eq!(view["total_rx"], 800, "traffic is stored, not derived from the live state");
        assert_eq!(view["total_tx"], 400);
        // The live entry went with the connection, so "offline since" must come
        // from the node row.
        assert_eq!(view["last_seen"], 1_700_000_000);
    }

    /// A capacity arrives twice -- once in the facts stored at the handshake, and
    /// again in every report -- and the two diverge as soon as a disk is mounted
    /// on a running machine, which the agent detects by re-reading its mount table
    /// every sample. Drawn from the stored copy, the card and the detail page
    /// showed the same host two different sizes until it reconnected.
    #[test]
    fn a_capacity_that_changed_since_the_handshake_is_the_reported_one() {
        let app = app();
        let id = node(&app, "n", true);
        // What the handshake stored: 30 GB of disk, 1 GB of swap.
        app.db
            .save_facts(
                id,
                &json!({"mem_total": 1_000, "swap_total": 1i64 << 30, "disk_total": 30i64 << 30}),
                "ip",
            )
            .unwrap();

        let offline = &visible_nodes(&app, true).unwrap()[0];
        assert_eq!(
            offline["disk_total"],
            30i64 << 30,
            "with nobody connected the stored facts are all there is"
        );

        // A 5 GB volume is mounted and swap is disabled. The same session, with no
        // second hello, so the stored facts do not change.
        let _held = connect(
            &app,
            id,
            json!({"mem_total": 1_000, "swap_total": 0, "disk_total": 35i64 << 30, "cpu": 1.0}),
        );
        let live = &visible_nodes(&app, true).unwrap()[0];
        assert_eq!(live["disk_total"], 35i64 << 30, "the report is the truth while the agent is connected");
        assert_eq!(live["swap_total"], 0, "swapoff means zero, not the gigabyte that was there at connect");
        assert_eq!(live["disk_total"], live["metrics"]["disk_total"], "one number, not two");
        assert_eq!(app.db.node(id).unwrap().unwrap().disk_total, 30i64 << 30, "and no extra write to get it");
    }

    /// A cycle the hourly renewal does not know never renews, exactly like
    /// `once`, while the panel shows whatever was stored. It is refused where it
    /// arrives, on both routes that can store one.
    #[tokio::test]
    async fn an_unknown_billing_cycle_is_refused() {
        let app = std::sync::Arc::new(app());
        let id = app.db.create_node(&crate::db::Node::default(), "cycle-token").unwrap();
        let patch = |cycle: &'static str| {
            let app = app.clone();
            async move {
                let body =
                    Ok(Json(serde_json::from_value::<NodePatch>(json!({"billing_cycle": cycle})).unwrap()));
                update_node(Admin, State(app), Path(id), body).await.status()
            }
        };
        for bad in ["Monthly", "weekly", "", "constructor"] {
            assert_eq!(patch(bad).await, StatusCode::BAD_REQUEST, "{bad:?}");
        }
        for good in ["monthly", "quarterly", "semiannual", "yearly", "biennial", "triennial", "once"] {
            assert_eq!(patch(good).await, StatusCode::OK, "{good}");
        }
        assert_eq!(app.db.node(id).unwrap().unwrap().billing_cycle, "once");
    }

    /// A patch aimed at a node that is gone is refused, not acknowledged: the
    /// panel would otherwise report a save that changed nothing. The traffic
    /// route used to fail the other way, as a storage error.
    #[tokio::test]
    async fn patching_a_missing_node_is_a_404_not_a_success() {
        let app = std::sync::Arc::new(app());
        let id = app.db.create_node(&crate::db::Node::default(), "patched-token").unwrap();
        let missing = id + 1_000;

        let node = |id: i64| {
            let app = app.clone();
            async move {
                let body = Ok(Json(serde_json::from_value::<NodePatch>(json!({"price": 5})).unwrap()));
                update_node(Admin, State(app), Path(id), body).await.status()
            }
        };
        assert_eq!(node(missing).await, StatusCode::NOT_FOUND);
        assert_eq!(node(id).await, StatusCode::OK);

        let traffic = |id: i64| {
            let app = app.clone();
            async move {
                let body = Json(crate::db::TrafficPatch { total_rx: Some(1), ..Default::default() });
                patch_traffic(Admin, State(app), Path(id), body).await.status()
            }
        };
        assert_eq!(traffic(missing).await, StatusCode::NOT_FOUND);
        assert_eq!(traffic(id).await, StatusCode::OK);
    }
}
