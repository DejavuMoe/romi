//! Registration windows and the key-for-token exchange.

use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;

use crate::auth::{client_ip, random_token};
use crate::clock;
use crate::db::{Node, RegistrationWindow, REGISTRATION_CLOSED};
use crate::{agent_ws, Shared};

use super::{fail, invalidate_snapshot, provisioning_allowed, storage, Admin, PROVISIONING_DENIED};

// ---- automatic registration ----

/// How long a registration window stays open.
///
/// Provisioning a batch of machines takes minutes, and the window expires on its
/// own rather than depending on someone returning to close it.
const REGISTER_WINDOW: i64 = 3600;

/// How many nodes one window may register.
///
/// Without it, whoever holds the key for the hour could fill the node table. A
/// hundred is well beyond a plausible batch and well short of a problem.
const REGISTER_LIMIT: i64 = 100;

/// Exchanges a registration key for a node token, so a batch of machines can be
/// provisioned with one command rather than one panel visit each.
///
/// No session stands behind this route: the caller is an unauthenticated
/// provisioning script on a machine that has never contacted the hub. A key
/// issued by the panel, valid only within [`REGISTER_WINDOW`], serves in place of
/// a session. Distribution routes are enabled only when the Hub was started
/// with a validated local Agent distribution (see `docs/deployment.md`).
///
/// One request costs two setting reads, then, with a correct key, a read of the
/// node list (at most a window's worth of registrations bigger than the hub
/// already is), a `COUNT` and an `INSERT`. It makes no outbound request, and the
/// router's 64 KiB body limit bounds the ignored body.
pub async fn agent_register(
    State(app): State<Shared>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    // Preserve the plain-text registration protocol for shell clients. The
    // Agent installer exchanges the open window's key for a permanent token.
    _hostname: String,
) -> Response {
    if !provisioning_allowed(&app, &headers) {
        return (StatusCode::FORBIDDEN, PROVISIONING_DENIED).into_response();
    }
    let ip = client_ip(&headers, peer.ip());
    // Counted separately from the sign-in page: a batch install started with a
    // stale key is a misconfigured deploy rather than an attack on the panel, and
    // a shared counter would lock the operator out of their own hub for LOCKOUT.
    if app.registrations.locked(ip) {
        return (StatusCode::TOO_MANY_REQUESTS, "too many attempts, try again later").into_response();
    }
    // One answer for both "no window is open" and "that key is wrong": the
    // difference is only useful to someone who has neither.
    let closed = || (StatusCode::FORBIDDEN, "registration is closed").into_response();
    let window = match storage(&app, |db| {
        Ok((
            db.get("register_until").and_then(|v| v.parse::<i64>().ok()).unwrap_or(0),
            db.get("register_key"),
        ))
    })
    .await
    {
        Ok(window) => window,
        Err(e) => return fail(e),
    };
    let (until, key) = window;
    let Some(key) = key.filter(|k| !k.is_empty() && clock::now() < until) else {
        return closed();
    };
    if agent_ws::bearer(&headers) != Some(key.as_str()) {
        // Only an incorrect key counts against the address. With the window
        // closed there is no secret to guess, and counting then would let anyone
        // lock an address they name in `X-Forwarded-For` out of the sign-in page.
        app.registrations.record_failure(ip);
        return closed();
    }
    // The body is the installer's hostname. It is not used: a registered node is
    // public by default, and its name is shown to anonymous visitors, which a
    // hostname must never be. The agent reports the hostname itself after
    // connecting, into the admin-only `hostname` field.
    let name = match storage(&app, |db| Ok(db.nodes()?.into_iter().map(|n| n.name).collect::<Vec<_>>())).await
    {
        Ok(taken) => random_node_name(&taken),
        Err(e) => return fail(e),
    };
    // Field defaults live in `Node`'s serde attributes and nowhere else.
    // `Node::default()` is a different set of values -- private, reset day 0 --
    // and a node registered here must match one added through the panel.
    let node = match serde_json::from_value::<Node>(json!({ "name": name })) {
        Ok(node) => node,
        Err(e) => return fail(e),
    };
    let token = random_token();
    let issued = token.clone();
    // The window's key and node budget are enforced inside the insert's
    // transaction: a batch of scripts starting together would each pass a
    // separate count, and the key read above may have been closed since.
    let window =
        Some(RegistrationWindow { key, until, since: until - REGISTER_WINDOW, limit: REGISTER_LIMIT });
    match storage(&app, move |db| db.create_node_within(&node, &issued, window)).await {
        Ok(_) => {
            app.registrations.clear(ip);
            invalidate_snapshot(&app);
            ([(axum::http::header::CACHE_CONTROL, "no-store")], token).into_response()
        }
        Err(e) if e.to_string().contains(crate::db::REGISTRATION_FULL) => {
            (StatusCode::FORBIDDEN, crate::db::REGISTRATION_FULL).into_response()
        }
        Err(e) if e.to_string().contains(REGISTRATION_CLOSED) => closed(),
        Err(e) => fail(e),
    }
}

/// A name for a registered node: `node-` and six lowercase letters or digits,
/// different from every name in `taken`.
///
/// Names are not unique in the schema and two registrations racing can still
/// draw the same one; at 36^6 that is not worth a lock. The modulo bias over a
/// byte is irrelevant for a label that is not a secret.
fn random_node_name(taken: &[String]) -> String {
    node_name(taken, rand::random)
}

/// `random_node_name` with the bytes drawn by `draw`, so a test can force a clash.
fn node_name(taken: &[String], mut draw: impl FnMut() -> [u8; 6]) -> String {
    const ALPHABET: &[u8; 36] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    loop {
        let suffix: String =
            draw().iter().map(|b| ALPHABET[usize::from(*b) % ALPHABET.len()] as char).collect();
        let name = format!("node-{suffix}");
        if !taken.contains(&name) {
            return name;
        }
    }
}

/// Opens a registration window with a fresh key. Any previous key stops working
/// the moment this returns.
pub async fn open_register(_: Admin, State(app): State<Shared>, headers: HeaderMap) -> Response {
    if !provisioning_allowed(&app, &headers) {
        return (StatusCode::FORBIDDEN, PROVISIONING_DENIED).into_response();
    }
    let key = random_token();
    let now = clock::now();
    let until = (now + REGISTER_WINDOW).to_string();
    let (written_key, written_until) = (key.clone(), until.clone());
    match storage(&app, move |db| {
        let since = db.nodes()?.iter().map(|node| node.id).max().unwrap_or(0);
        // One write: a window is its key, its start and its end together.
        let window = vec![
            ("register_key".to_owned(), written_key),
            ("register_since_id".to_owned(), since.to_string()),
            ("register_until".to_owned(), written_until),
        ];
        db.set_all(window, false, clock::now())?;
        Ok(since)
    })
    .await
    {
        Ok(since) => Json(json!({
            "register_key": key, "register_until": until, "register_since_id": since.to_string(),
            "now": now.to_string(),
        }))
        .into_response(),
        Err(e) => fail(e),
    }
}

/// Closes the window early, before the hour elapses.
pub async fn close_register(_: Admin, State(app): State<Shared>) -> Response {
    match storage(&app, |db| {
        let closed =
            vec![("register_key".to_owned(), String::new()), ("register_until".to_owned(), "0".to_owned())];
        db.set_all(closed, false, clock::now())
    })
    .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => fail(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::nodes;
    use crate::api::tests::{app, domain_headers, node};
    use serde_json::Value;

    /// Every gate on the anonymous route, in the order a batch install encounters
    /// them: closed, wrong key, open, expired, closed manually.
    #[tokio::test]
    async fn registration_only_works_inside_a_window_the_panel_opened() {
        let app = std::sync::Arc::new(app());
        let register = |key: Option<&str>, name: &str| {
            let mut headers = domain_headers();
            if let Some(key) = key {
                headers.insert("authorization", format!("Bearer {key}").parse().unwrap());
            }
            agent_register(
                State(app.clone()),
                ConnectInfo("198.51.100.7:40000".parse().unwrap()),
                headers,
                name.to_owned(),
            )
        };

        // Nothing was opened, so no key is correct.
        assert_eq!(register(Some("guess"), "a").await.status(), StatusCode::FORBIDDEN);
        assert!(app.db.nodes().unwrap().is_empty());

        assert_eq!(open_register(Admin, State(app.clone()), domain_headers()).await.status(), StatusCode::OK);
        let key = app.db.get("register_key").unwrap();
        assert_eq!(register(Some("guess"), "a").await.status(), StatusCode::FORBIDDEN);
        assert_eq!(register(None, "a").await.status(), StatusCode::FORBIDDEN);
        assert!(app.db.nodes().unwrap().is_empty());

        let issued = register(Some(&key), "db-prod-01\n").await;
        assert_eq!(issued.status(), StatusCode::OK);
        let token = axum::body::to_bytes(issued.into_body(), usize::MAX).await.unwrap().to_vec();
        let token = String::from_utf8(token).unwrap();
        // The purpose of the route: what returned is a token an agent can connect
        // with, not merely a 200.
        let id = app.db.node_by_token(&token).unwrap().expect("token opens a node");
        let node = app.db.nodes().unwrap().into_iter().find(|n| n.id == id).unwrap();
        // A registered node is public, so its name is not the hostname the
        // installer sent: anonymous visitors would read it.
        assert_ne!(node.name, "db-prod-01");
        let suffix = node.name.strip_prefix("node-").expect("a random name");
        assert!(suffix.len() == 6 && suffix.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()));
        // Registered nodes take the panel's defaults rather than `Node::default()`.
        assert!(node.public);
        assert_eq!(node.traffic_reset_day, 1);
        // The anonymous list does not carry the hostname anywhere, also once the
        // agent has reported it into its admin-only field.
        app.db.set("public_page", "on").unwrap();
        app.db.save_facts(id, &json!({"hostname": "db-prod-01"}), "198.51.100.9").unwrap();
        invalidate_snapshot(&app);
        let anonymous = nodes(State(app.clone()), HeaderMap::new()).await;
        assert_eq!(anonymous.status(), StatusCode::OK);
        let body = axum::body::to_bytes(anonymous.into_body(), usize::MAX).await.unwrap();
        let body = String::from_utf8(body.to_vec()).unwrap();
        assert!(body.contains(&node.name), "the node is listed");
        assert!(!body.contains("db-prod-01"), "but not its hostname: {body}");

        // An hour later the same key is worthless, which is what makes leaving the
        // window open harmless.
        app.db.set("register_until", &(clock::now() - 1).to_string()).unwrap();
        assert_eq!(register(Some(&key), "b").await.status(), StatusCode::FORBIDDEN);

        // Reopened, then closed manually: the key from the open window stops
        // working.
        open_register(Admin, State(app.clone()), domain_headers()).await;
        let key = app.db.get("register_key").unwrap();
        assert_eq!(close_register(Admin, State(app.clone())).await.status(), StatusCode::NO_CONTENT);
        assert_eq!(register(Some(&key), "c").await.status(), StatusCode::FORBIDDEN);
        assert_eq!(app.db.nodes().unwrap().len(), 1);
    }

    /// A drawn name that is already in use is drawn again.
    #[test]
    fn a_random_node_name_avoids_the_names_taken() {
        let mut draws = [[0u8; 6], [0; 6], [1, 2, 3, 26, 27, 35]].into_iter();
        let name = node_name(&["node-aaaaaa".to_owned()], || draws.next().unwrap());
        assert_eq!(name, "node-bcd019");
        assert_eq!(draws.len(), 0, "both clashing draws were refused");
    }

    /// Window membership can distinguish pre-existing nodes in the opening second.
    #[tokio::test]
    async fn registration_window_records_the_existing_id_boundary() {
        let app = std::sync::Arc::new(app());
        let before = node(&app, "before", true);
        let opened = open_register(Admin, State(app.clone()), domain_headers()).await;
        let body = axum::body::to_bytes(opened.into_body(), 4096).await.unwrap();
        let window: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(window["register_since_id"], before.to_string());
        assert_eq!(app.db.get("register_since_id"), Some(before.to_string()));
        // The end of the window and the clock it is measured against, together:
        // the panel counts down between the two, not against the browser's clock.
        let stamp = |key: &str| window[key].as_str().unwrap().parse::<i64>().unwrap();
        assert_eq!(stamp("register_until") - stamp("now"), REGISTER_WINDOW);
        let after = node(&app, "after", true);
        assert!(after > before);
        assert!(app.db.nodes().unwrap().iter().all(|node| node.created_at > 0));
    }

    /// The ceiling on the anonymous route: a leaked key cannot fill the table.
    #[tokio::test]
    async fn one_window_stops_registering_at_the_limit() {
        let app = std::sync::Arc::new(app());
        open_register(Admin, State(app.clone()), domain_headers()).await;
        let key = app.db.get("register_key").unwrap();
        for i in 0..REGISTER_LIMIT {
            node(&app, &format!("n{i}"), true);
        }
        let mut headers = domain_headers();
        headers.insert("authorization", format!("Bearer {key}").parse().unwrap());
        let refused = agent_register(
            State(app.clone()),
            ConnectInfo("198.51.100.7:40000".parse().unwrap()),
            headers,
            "one-too-many".to_owned(),
        )
        .await;
        assert_eq!(refused.status(), StatusCode::FORBIDDEN);
        assert_eq!(app.db.nodes().unwrap().len() as i64, REGISTER_LIMIT);
    }

    /// The install script and the sign-in page keep separate counters: five
    /// machines started with a stale key is a misconfigured deploy, and a shared
    /// counter would lock the operator out of the panel for the lockout window.
    #[tokio::test]
    async fn a_wrong_registration_key_does_not_lock_the_sign_in_page() {
        let app = std::sync::Arc::new(app());
        app.db.set("register_key", "the-key").unwrap();
        app.db.set("register_until", &(clock::now() + 60).to_string()).unwrap();
        let mut headers = domain_headers();
        headers.insert("authorization", "Bearer wrong".parse().unwrap());
        let peer: std::net::SocketAddr = "198.51.100.7:9000".parse().unwrap();

        // The attempt after the last permitted one answers 429 rather than 403.
        for _ in 0..5 {
            let refused =
                agent_register(State(app.clone()), ConnectInfo(peer), headers.clone(), "n".into()).await;
            assert_eq!(refused.status(), StatusCode::FORBIDDEN);
        }
        assert!(app.registrations.locked(peer.ip()), "the register route counts its own failures");
        assert!(!app.throttle.locked(peer.ip()), "and the panel's sign-in page is not one of them");
    }
}
