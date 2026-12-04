//! The browser live stream and the snapshot it shares with the node list.

use axum::extract::ws::{Message, Utf8Bytes, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};

use crate::auth::current_session;
use crate::clock;
use crate::{App, Shared};

use super::{same_origin, visible_nodes};

/// Per-connection read buffer for both WebSocket surfaces. The 128 KiB default
/// would be tens of megabytes across a few hundred agents, for frames a few
/// hundred bytes long.
pub const SOCKET_BUFFER: usize = 4 * 1024;

/// Largest frame either socket accepts, matching the 64 KiB cap on the HTTP
/// body. That limit is a tower layer and never applies here, where the default
/// ceiling is 64 MiB -- reachable with a node's own token, for content that is
/// stored and then served to every viewer of the public page.
///
/// Both halves are set wherever this is used. `max_message_size` alone bounds
/// the assembled message, but tungstenite buffers each *frame* whole before the
/// message length is known, and its own frame default is 16 MiB; a sender that
/// never sets FIN could therefore hold that much per connection against a limit
/// that reads as 64 KiB.
pub const MAX_FRAME: usize = 64 * 1024;

/// How long one rendered snapshot is reused. Just under the push interval, so
/// every tick rebuilds once and no viewer receives a stale frame twice.
fn push_interval() -> std::time::Duration {
    #[cfg(feature = "bench")]
    if let Some(ms) = std::env::var("ROMI_BENCH_PUSH_MS").ok().and_then(|v| v.parse::<u64>().ok()) {
        return std::time::Duration::from_millis(ms.clamp(500, 5000));
    }
    std::time::Duration::from_secs(2)
}

/// One rendered node list, and how it differs from the one before it.
#[derive(Default)]
pub struct Snapshot {
    /// When it was built, in milliseconds; zero asks for a rebuild.
    built: i64,
    /// One more for every build. A stream that sent the frame numbered one
    /// less may send [`Snapshot::delta`] in place of the whole list.
    seq: u64,
    nodes: Vec<Value>,
    frame: Utf8Bytes,
    /// What changed since the previous build, or `None` when that cannot be
    /// said as changed fields alone.
    delta: Option<Utf8Bytes>,
}

/// What one stream sends for a snapshot, given the number of the last frame it
/// sent: only the changes when it holds the frame they follow, nothing new when
/// it already holds this one, and the whole list otherwise -- the first frame,
/// and any time a build happened between two of its ticks.
fn frame_after(snapshot: &Snapshot, sent: Option<u64>) -> Utf8Bytes {
    match (sent, &snapshot.delta) {
        (Some(sent), _) if sent == snapshot.seq => {
            Utf8Bytes::from(json!({"seq": sent, "base": sent, "changed": []}).to_string())
        }
        (Some(sent), Some(delta)) if sent + 1 == snapshot.seq => delta.clone(),
        _ => snapshot.frame.clone(),
    }
}

/// The fields of each node that differ from `before`, as one frame. A node that
/// was not there is given whole; one that left is absent from `ids`, which also
/// carries the order. `None` when a node lost a field: a merge cannot say that.
fn delta_frame(before: &[Value], after: &[Value], seq: u64, admin: bool) -> Option<Utf8Bytes> {
    let id = |node: &Value| node.get("id").and_then(Value::as_i64);
    let previous: std::collections::HashMap<i64, &Value> =
        before.iter().filter_map(|node| Some((id(node)?, node))).collect();
    let mut ids = Vec::with_capacity(after.len());
    let mut changed = Vec::new();
    for node in after {
        let key = id(node)?;
        ids.push(key);
        let fields = node.as_object()?;
        let Some(old) = previous.get(&key).and_then(|old| old.as_object()) else {
            changed.push(node.clone());
            continue;
        };
        if old.keys().any(|name| !fields.contains_key(name)) {
            return None;
        }
        let mut patch = serde_json::Map::new();
        for (name, value) in fields {
            if old.get(name) != Some(value) {
                patch.insert(name.clone(), value.clone());
            }
        }
        if !patch.is_empty() {
            patch.insert("id".into(), json!(key));
            changed.push(Value::Object(patch));
        }
    }
    Some(Utf8Bytes::from(
        json!({"seq": seq, "base": seq - 1, "ids": ids, "changed": changed, "admin": admin}).to_string(),
    ))
}

/// The payload of `GET /api/nodes`, and the first frame of every stream.
pub(super) fn live_snapshot(app: &App, full: bool) -> Utf8Bytes {
    with_snapshot(app, full, |snapshot| snapshot.frame.clone())
}

/// Runs `read` on the current node list, which is built at most once per tick
/// however many tabs are watching: the public page is anonymous, so a
/// per-connection build would make viewer count a multiplier on database work.
/// Two slots, because the admin view carries fields the public one must never
/// expose.
fn with_snapshot<T>(app: &App, full: bool, read: impl FnOnce(&Snapshot) -> T) -> T {
    let now = clock::now_millis();
    let slot = usize::from(full);
    let mut cache = app.snapshot.lock().unwrap_or_else(|e| e.into_inner());
    // A cached frame's age must be non-negative. A wall clock can step backwards
    // -- NTP correcting a fresh boot -- and against a bare upper bound the
    // resulting negative reads as young, pinning the panel to a stale frame until
    // real time catches up.
    #[cfg(feature = "bench")]
    let reuse = std::env::var_os("ROMI_BENCH_NO_SNAPSHOT_CACHE").is_none();
    #[cfg(not(feature = "bench"))]
    let reuse = true;
    let ttl = push_interval().as_millis() as i64 - 100;
    if reuse && (0..ttl).contains(&now.saturating_sub(cache[slot].built)) {
        return read(&cache[slot]);
    }
    let nodes = visible_nodes(app, full).unwrap_or_default();
    let seq = cache[slot].seq + 1;
    // `admin` is included so the panel's first fetch and its stream share one
    // cached frame.
    let frame = Utf8Bytes::from(json!({"seq": seq, "nodes": nodes, "admin": full}).to_string());
    let delta = (seq > 1).then(|| delta_frame(&cache[slot].nodes, &nodes, seq, full)).flatten();
    cache[slot] = Snapshot { built: now, seq, nodes, frame, delta };
    read(&cache[slot])
}

/// Drops the cached frames so the next push rebuilds. Without it a node just
/// added in the panel would disappear from the list until the frame expires.
pub(crate) fn invalidate_snapshot(app: &App) {
    for slot in app.snapshot.lock().unwrap_or_else(|e| e.into_inner()).iter_mut() {
        slot.built = 0;
    }
}

/// What one tick of a browser stream may send: the admin frame while the session
/// that opened it remains live, the public frame while the status page remains
/// open to anonymous callers, and nothing once either ceases to hold.
///
/// Both are checked every tick rather than at the handshake alone, because a
/// socket outlives both answers. The admin frame contains private node metadata,
/// so it must stop when its session is revoked. Tokens are never included in
/// either frame. The public frame is what an operator withdraws by
/// switching the status page off, and a socket opened a minute earlier would
/// continue sending it for as long as the tab stayed open: `live_ws` refuses new
/// anonymous connections from that moment and `nodes` answers them 401, leaving
/// this the only remaining route. Whatever the handshake tested must be tested
/// here as well.
pub(super) fn stream_audience(app: &App, session: Option<&str>) -> Option<bool> {
    match session {
        Some(hash) => app.db.session_valid(hash).then_some(true),
        None => app.public_page().then_some(false),
    }
}

/// Anonymous streams one client may hold at once. Enough for a few tabs, or a
/// household behind one address; far short of the 64 public seats, so no single
/// caller can take them all and close the status page to everyone else.
const VIEWERS_PER_CLIENT: usize = 4;

/// One anonymous stream's claim on its client's allowance, released on drop --
/// including when the upgrade never completes and the closure holding it is
/// discarded.
pub(crate) struct ViewerSeat {
    app: Shared,
    key: std::net::IpAddr,
}

impl ViewerSeat {
    fn take(app: &Shared, ip: std::net::IpAddr) -> Option<Self> {
        // Counted per client as `throttle_key` defines one: an IPv6 /64.
        let key = crate::auth::throttle_key(ip);
        let mut held = app.anonymous_viewers.lock().unwrap_or_else(|e| e.into_inner());
        let count = held.entry(key).or_default();
        if *count >= VIEWERS_PER_CLIENT {
            return None;
        }
        *count += 1;
        Some(Self { app: app.clone(), key })
    }
}

impl Drop for ViewerSeat {
    fn drop(&mut self) {
        let mut held = self.app.anonymous_viewers.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(count) = held.get_mut(&self.key) {
            *count -= 1;
            // Emptied entries are removed, or the map would grow by one key for
            // every address that ever opened the status page.
            if *count == 0 {
                held.remove(&self.key);
            }
        }
    }
}

/// The session a live stream is opened under, if any.
///
/// The digest rather than the result: signing out must reach a stream already
/// running, and only the row it names can report whether it has.
///
/// A WebSocket handshake is a GET, so `SameSite=Lax` sends the cookie along
/// from any same-site page, and nothing stops that page reading the frames. A
/// handshake from another origin is therefore treated as anonymous, whatever
/// cookie it carries: it gets the public frame, or 401 with the page closed.
fn stream_session(app: &App, headers: &HeaderMap) -> Option<String> {
    current_session(headers).filter(|hash| app.db.session_valid(hash)).filter(|_| same_origin(app, headers))
}

/// Live stream for the browser. Each connection runs its own timer -- simpler to
/// reason about than a fan-out channel -- over a shared snapshot, so a timer
/// costs no more than a send.
///
/// `?delta=1` asks for changes only after the first frame. It is asked for
/// rather than assumed: a tab that loaded its script before an upgrade reads
/// every frame as a whole list.
pub async fn live_ws(
    State(app): State<Shared>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    let delta = query.as_deref().is_some_and(|query| query.split('&').any(|pair| pair == "delta=1"));
    let session = stream_session(&app, &headers);
    if session.is_none() && !app.public_page() {
        return (StatusCode::UNAUTHORIZED, "sign-in required").into_response();
    }
    // Only the anonymous side is counted per client: a session is already an
    // identity, and the operator's own seats are the reserved pool.
    let seat = match session {
        Some(_) => None,
        None => match ViewerSeat::take(&app, crate::auth::client_ip(&headers, peer.ip())) {
            Some(seat) => Some(seat),
            None => {
                return (StatusCode::TOO_MANY_REQUESTS, "too many live views from this address")
                    .into_response();
            }
        },
    };
    let Ok(permit) = app.viewer_gate[usize::from(session.is_some())].clone().try_acquire_owned() else {
        return (StatusCode::SERVICE_UNAVAILABLE, "live viewer capacity reached").into_response();
    };
    upgrade
        .read_buffer_size(SOCKET_BUFFER)
        .write_buffer_size(SOCKET_BUFFER)
        .max_message_size(MAX_FRAME)
        .max_frame_size(MAX_FRAME)
        .on_upgrade(move |socket| async move {
            let (_permit, _seat) = (permit, seat);
            stream_live(app, socket, session, delta).await;
        })
}

async fn stream_live(app: Shared, mut socket: WebSocket, session: Option<String>, delta: bool) {
    // The number of the last frame this stream sent, when it sends changes.
    let mut sent: Option<u64> = None;
    let mut ticker = tokio::time::interval(push_interval());
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            _ = ticker.tick() => {
                // Closed rather than downgraded to the public frame, which would
                // leave the panel rendering a list with every admin field
                // missing. The close allows a client to re-query /api/me and
                // determine its current state.
                let Some(full) = stream_audience(&app, session.as_deref()) else { break };
                let (seq, frame) = with_snapshot(&app, full, |snapshot| {
                    (snapshot.seq, frame_after(snapshot, sent.filter(|_| delta)))
                });
                if !matches!(
                    tokio::time::timeout(std::time::Duration::from_secs(5), socket.send(Message::Text(frame)))
                        .await,
                    Ok(Ok(()))
                ) {
                    break;
                }
                sent = Some(seq);
            }
            // Read as well as written. Neither page ever sends on this socket, so
            // anything but a ping is the end of it: a close frame, a dropped
            // connection, or a client that has no business talking here. Without
            // this read a closed tab kept its seat until a later send happened to
            // fail, and a ping was never answered -- the reply is queued by the
            // read and flushed by the next send.
            inbound = socket.recv() => match inbound {
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                _ => break,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::tests::{app, domain_headers, node};
    use crate::auth::{random_token, sha256};
    use axum::http::header;

    /// A live stream from another origin carries the cookie -- the handshake is
    /// a GET -- but must not be served the admin frame on it.
    #[test]
    fn a_cross_origin_stream_is_not_given_the_session() {
        let app = app();
        let token = random_token();
        app.db.create_session(&crate::auth::sha256(&token), clock::now() + 3600).unwrap();
        let mut headers = domain_headers();
        headers.insert(header::COOKIE, format!("{}={token}", crate::auth::COOKIE).parse().unwrap());

        assert!(stream_session(&app, &headers).is_some(), "no Origin: the session stands");
        headers.insert(header::ORIGIN, "https://monitor.example.com".parse().unwrap());
        assert!(stream_session(&app, &headers).is_some(), "same origin: the session stands");
        headers.insert(header::ORIGIN, "https://evil.example.com".parse().unwrap());
        assert!(stream_session(&app, &headers).is_none(), "another origin streams as anonymous");
        // Which then means 401 while the status page is closed, and the public
        // frame while it is open.
        assert!(!app.public_page());
        assert_eq!(stream_audience(&app, None), None);
        app.db.set("public_page", "on").unwrap();
        assert_eq!(stream_audience(&app, None), Some(false));
    }

    /// A stream outlives the request that opened it, so everything the handshake
    /// tested must be re-read rather than captured -- both answers, not one. The
    /// admin frame carries private node details, and the public frame
    /// is what switching the status page off is meant to withdraw; a socket
    /// surviving either decision would continue sending what was withdrawn.
    #[test]
    fn a_stream_re_reads_both_answers_its_handshake_tested() {
        let app = app();
        app.db.set("public_page", "on").unwrap();
        let hash = sha256("live-token");
        app.db.create_session(&hash, clock::now() + 3_600).unwrap();

        assert_eq!(stream_audience(&app, Some(&hash)), Some(true), "a live session gets the admin frame");
        assert_eq!(stream_audience(&app, None), Some(false), "an anonymous stream gets the public one");

        // Signing out, another device revoking this one, a password change and a
        // restore all manifest as this row disappearing.
        app.db.drop_session(&hash).unwrap();
        assert_eq!(stream_audience(&app, Some(&hash)), None, "a revoked session must end its stream");

        // The other half. `live_ws` refuses a new anonymous connection from here
        // and `nodes` answers 401, so a stream that continued was the only
        // remaining route, for as long as the tab stayed open.
        app.db.create_session(&hash, clock::now() + 3_600).unwrap();
        app.db.set("public_page", "off").unwrap();
        assert_eq!(stream_audience(&app, None), None, "closing the status page must end anonymous streams");
        assert_eq!(stream_audience(&app, Some(&hash)), Some(true), "a signed-in operator still gets theirs");
    }

    #[test]
    fn the_shared_snapshot_keeps_the_two_audiences_apart() {
        let app = app();
        let open = node(&app, "open", true);
        node(&app, "hidden", false);
        app.db.save_facts(open, &json!({"hostname": "vps-1"}), "198.51.100.9").unwrap();

        let public = live_snapshot(&app, false);
        let admin = live_snapshot(&app, true);
        // Caching must never let one audience's payload reach the other.
        assert!(!public.as_str().contains("198.51.100.9"), "the public frame must carry no address");
        assert!(!public.as_str().contains("hidden"), "the public frame must carry no private node");
        assert!(admin.as_str().contains("198.51.100.9") && admin.as_str().contains("hidden"));
        assert!(!public.as_str().contains("created_at"));
        assert!(admin.as_str().contains("created_at"));
        assert!(app.db.nodes().unwrap().iter().all(|node| node.created_at > 0));

        // Two reads over unchanged data prove nothing, since a rebuild returns the
        // same bytes, so the data is modified first.
        node(&app, "late", true);
        assert_eq!(live_snapshot(&app, false), public, "the frame is reused, not rebuilt per viewer");
    }

    #[test]
    fn a_clock_stepping_backwards_does_not_pin_a_stale_frame() {
        let app = app();
        node(&app, "first", true);
        live_snapshot(&app, false);

        // NTP correcting a fresh boot leaves the cached stamp in the future, which
        // does not constitute a young frame.
        app.snapshot.lock().unwrap()[0].built = clock::now_millis() + 60_000;
        node(&app, "added-after", true);
        assert!(live_snapshot(&app, false).as_str().contains("added-after"));
    }

    /// One client holds at most `VIEWERS_PER_CLIENT` anonymous streams, an IPv6
    /// client is one /64, and a seat is returned when its stream ends.
    #[test]
    fn anonymous_viewer_seats_are_counted_per_client() {
        let app = std::sync::Arc::new(app());
        let ip = |s: &str| s.parse::<std::net::IpAddr>().unwrap();

        let held: Vec<_> =
            (0..VIEWERS_PER_CLIENT).map(|_| ViewerSeat::take(&app, ip("198.51.100.7")).unwrap()).collect();
        assert!(ViewerSeat::take(&app, ip("198.51.100.7")).is_none(), "the allowance is spent");
        // Another client is unaffected, including one reported as an IPv4-mapped
        // IPv6 address by a dual-stack listener -- it is the same host as its
        // plain form, so it shares that allowance rather than getting its own.
        assert!(ViewerSeat::take(&app, ip("198.51.100.8")).is_some());
        assert!(ViewerSeat::take(&app, ip("::ffff:198.51.100.7")).is_none());

        drop(held);
        assert!(ViewerSeat::take(&app, ip("198.51.100.7")).is_some(), "a finished stream returns its seat");

        // Fresh addresses from one /64 are still one client; the next /64 is not.
        let prefix: Vec<_> = (1..=VIEWERS_PER_CLIENT)
            .map(|n| ViewerSeat::take(&app, ip(&format!("2001:db8:0:1::{n:x}"))).unwrap())
            .collect();
        assert!(ViewerSeat::take(&app, ip("2001:db8:0:1::ffff")).is_none());
        assert!(ViewerSeat::take(&app, ip("2001:db8:0:2::1")).is_some());
        drop(prefix);

        // Nothing lingers once every stream has ended.
        assert!(app.anonymous_viewers.lock().unwrap().is_empty());
    }

    /// What a stream that asked for changes is sent, and what a browser makes
    /// of it: applying each frame to the list before it gives the list a whole
    /// frame would have carried.
    #[test]
    fn a_stream_sends_only_what_changed_and_the_result_is_the_whole_list() {
        // The merge the pages do: fields over the node they belong to, in the
        // order `ids` gives.
        fn apply(list: &[Value], frame: &Value) -> Vec<Value> {
            if let Some(nodes) = frame.get("nodes") {
                return nodes.as_array().unwrap().clone();
            }
            let Some(ids) = frame.get("ids") else { return list.to_vec() };
            let mut by_id: std::collections::HashMap<i64, Value> =
                list.iter().map(|node| (node["id"].as_i64().unwrap(), node.clone())).collect();
            for patch in frame["changed"].as_array().unwrap() {
                let node = by_id.entry(patch["id"].as_i64().unwrap()).or_insert_with(|| json!({}));
                for (name, value) in patch.as_object().unwrap() {
                    node[name.as_str()] = value.clone();
                }
            }
            ids.as_array().unwrap().iter().map(|id| by_id[&id.as_i64().unwrap()].clone()).collect()
        }
        let app = app();
        let first = node(&app, "first", true);
        let second = node(&app, "second", true);
        let rebuilt = |app: &App| {
            invalidate_snapshot(app);
            with_snapshot(app, false, |snapshot| (snapshot.seq, snapshot.nodes.clone()))
        };
        let frame = |app: &App, sent: Option<u64>| -> Value {
            with_snapshot(app, false, |snapshot| {
                serde_json::from_str(frame_after(snapshot, sent).as_str()).unwrap()
            })
        };

        let (seq, _) = rebuilt(&app);
        let whole = frame(&app, None);
        assert_eq!(whole["nodes"].as_array().unwrap().len(), 2, "the first frame is the whole list");
        let mut held = apply(&[], &whole);

        // Nothing built since: the stream is told so, in a few bytes.
        let same = frame(&app, Some(seq));
        assert_eq!(same, json!({"seq": seq, "base": seq, "changed": []}));

        // One node renamed: one field of one node travels.
        app.db
            .update_node(first, &crate::db::NodePatch { name: Some("renamed".into()), ..Default::default() })
            .unwrap();
        let (next, nodes) = rebuilt(&app);
        let change = frame(&app, Some(seq));
        assert_eq!(change["base"], json!(seq));
        assert_eq!(change["changed"], json!([{"id": first, "name": "renamed"}]));
        held = apply(&held, &change);
        assert_eq!(held, nodes);

        // One added and one removed: the new one whole, the order in `ids`.
        let third = node(&app, "third", true);
        app.db.delete_node(second).unwrap();
        let (last, nodes) = rebuilt(&app);
        let change = frame(&app, Some(next));
        assert_eq!(change["ids"], json!([first, third]));
        assert_eq!(change["changed"].as_array().unwrap().len(), 1);
        held = apply(&held, &change);
        assert_eq!(held, nodes);

        // A stream that missed a build is sent the whole list again, as is one
        // that never asked for changes.
        assert!(frame(&app, Some(seq)).get("nodes").is_some());
        assert!(frame(&app, None).get("nodes").is_some());
        assert_eq!(frame(&app, None)["seq"], json!(last));
    }

    /// A node that lost a field cannot be described as changed fields, so the
    /// build carries no delta and every stream falls back to the whole list.
    #[test]
    fn a_dropped_field_falls_back_to_the_whole_list() {
        let before = [json!({"id": 1, "name": "a", "extra": 1})];
        assert!(delta_frame(&before, &[json!({"id": 1, "name": "a"})], 2, false).is_none());
        let unchanged = delta_frame(&before, &before, 2, false).unwrap();
        let unchanged: Value = serde_json::from_str(unchanged.as_str()).unwrap();
        assert_eq!(unchanged, json!({"seq": 2, "base": 1, "ids": [1], "changed": [], "admin": false}));
    }
}
