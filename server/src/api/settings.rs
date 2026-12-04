//! Settings and session routes.

use axum::extract::{ConnectInfo, Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};

use crate::auth::{client_ip, current_session, hash_password, issue_session, issued_at, with_cookies};
use crate::clock;
use crate::{App, Shared};

use super::{bad, fail, invalidate_snapshot, storage, Admin};

/// Settings the panel may read. Secrets are deliberately excluded: the client can
/// set the GitHub secret but never read it back.
const READABLE_SETTINGS: &[&str] = &[
    "site_name",
    "public_page",
    "public_default_view",
    "admin_username",
    "maintenance_days",
    "online_grace_minutes",
    "geolite_url",
    "retention_days",
];

/// Every live session, with the caller's own marked.
///
/// `id` is the stored SHA-256 of the session token rather than the token itself:
/// it identifies a row without being presentable as a cookie.
pub async fn sessions(_: Admin, State(app): State<Shared>, headers: HeaderMap) -> Response {
    let mine = current_session(&headers);
    match storage(&app, |db| db.sessions()).await {
        Ok(rows) => Json(
            rows.into_iter()
                .map(|(hash, expires_at)| {
                    json!({
                        "current": mine.as_deref() == Some(hash.as_str()),
                        "created_at": issued_at(expires_at),
                        "id": hash,
                    })
                })
                .collect::<Vec<_>>(),
        )
        .into_response(),
        Err(e) => fail(e),
    }
}

/// Deleting a row that no longer exists is not an error: two panels open on the
/// same list both achieve the requested sign-out.
pub async fn delete_session(_: Admin, State(app): State<Shared>, Path(id): Path<String>) -> Response {
    match storage(&app, move |db| db.drop_session(&id)).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => fail(e),
    }
}

pub async fn settings(_: Admin, State(app): State<Shared>) -> Json<Value> {
    let mut out = serde_json::Map::new();
    for key in READABLE_SETTINGS {
        out.insert((*key).to_owned(), json!(app.db.get(key).unwrap_or_default()));
    }
    for (key, default) in [
        ("admin_username", "admin"),
        ("maintenance_days", "0"),
        ("online_grace_minutes", "5"),
        ("public_default_view", "cards"),
    ] {
        out.insert(key.into(), json!(app.db.get(key).unwrap_or_else(|| default.into())));
    }
    // The one readable key with a default that also rejects the empty string:
    // `setting_error` below refuses "" and `save_settings` writes nothing when any
    // key fails, so a hub where this was never set returned "" here and then
    // rejected the entire settings form, naming a field that was never edited.
    // `retention_days()` already holds the default `prune` and the data page read,
    // so it answers here as well.
    out.insert("retention_days".into(), json!(app.db.retention_days().to_string()));
    // As every page and notification shows it, so the form starts from the name
    // in use rather than from an empty field.
    out.insert("site_name".into(), json!(app.db.site_name()));
    // Read-only here. A window is opened and closed through its own route, so the
    // key is always one the hub generated, and `save_settings` continues to refuse
    // these names.
    for key in ["register_key", "register_until", "register_since_id"] {
        out.insert(key.into(), json!(app.db.get(key).unwrap_or_default()));
    }
    // What `register_until` is measured against. The panel counts the window
    // down, and a browser clock a few minutes off would otherwise show it open
    // after it closed, or closed while it still accepts nodes.
    out.insert("now".into(), json!(crate::clock::now().to_string()));
    crate::notify::settings(&app, &mut out);
    Json(Value::Object(out))
}

/// Why one setting cannot be stored, or `None` when it can.
///
/// Separate from the write below because every key is validated before any is
/// written: changing the password drops every session, and a 400 raised
/// afterwards -- on a later key, in whatever order the map iterates -- carries no
/// Set-Cookie, signing the admin out of every device through a password change
/// the UI reported as rejected.
pub(super) fn setting_error(_app: &App, key: &str, value: &Value) -> Option<String> {
    // Settings are stored as text. A caller sending the natural JSON type --
    // `{"public_page": false}`, `{"retention_days": 7}` -- was formerly skipped by
    // a bare `continue`, so nothing was written while the response reported
    // success.
    let Some(value) = value.as_str() else { return Some(format!("{key} must be a string")) };
    match key {
        "public_default_view" if !matches!(value, "cards" | "list") => {
            Some("public default view must be cards or list".into())
        }
        "public_page" if !matches!(value, "on" | "off") => Some(format!("{key} must be on or off")),

        // Housekeeping clamps whatever it reads, so an unparsable value would be
        // stored, echoed back, and silently mean 7 days indefinitely.
        "retention_days" if !value.parse::<i64>().is_ok_and(|d| (1..=3_650).contains(&d)) => {
            Some("retention days must be a number from 1 to 3650".into())
        }
        "admin_username"
            if value.is_empty()
                || value.len() > 64
                || !value.chars().all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c)) =>
        {
            Some("account must contain 1-64 letters, digits, dots, underscores or hyphens".into())
        }
        "maintenance_days" if !matches!(value, "0" | "7" | "30" | "90" | "180") => {
            Some("invalid maintenance period".into())
        }
        "online_grace_minutes" if !value.parse::<u32>().is_ok_and(|n| (1..=60).contains(&n)) => {
            Some("online grace must be 1-60 minutes".into())
        }
        "geolite_url" if !value.is_empty() && !crate::geo::valid_url(value) => {
            Some("GeoLite URL must be an HTTPS URL without credentials".into())
        }
        "admin_password" if value.len() < 12 => Some("password must be at least 12 characters".into()),
        "admin_password" => None,
        // Consumed by `save_settings`, never stored: it is the proof that the
        // caller knows the password they are replacing.
        CURRENT_PASSWORD if value.is_empty() => Some("current password is required".into()),
        CURRENT_PASSWORD => None,
        k if k.starts_with("notify_") => crate::notify::setting_error(k, value),
        k if READABLE_SETTINGS.contains(&k) => None,
        _ => Some(format!("unknown setting: {key}")),
    }
}

/// Field carrying the caller's existing password. Verified and discarded; it is
/// never written to `setting`.
const CURRENT_PASSWORD: &str = "current_password";

/// Settings whose change has to be proven with the current password.
///
/// Both of them are the credential itself: together they are the whole local
/// sign-in. A session is not proof of the password -- one left open on an
/// unattended machine, or lifted from a browser, would otherwise be enough to
/// lock the operator out of their own hub.
const CREDENTIAL_SETTINGS: [&str; 2] = ["admin_password", "admin_username"];

pub async fn save_settings(
    _: Admin,
    State(app): State<Shared>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let Some(map) = body.as_object() else { return bad("expected an object") };
    for (key, value) in map {
        if let Some(message) = setting_error(&app, key, value) {
            return bad(&message);
        }
    }
    // Before anything is written, and before the expensive verification below,
    // so a patch that changes a credential without offering proof costs nothing.
    if map.keys().any(|key| CREDENTIAL_SETTINGS.contains(&key.as_str())) {
        let Some(offered) = map.get(CURRENT_PASSWORD).and_then(Value::as_str) else {
            return (StatusCode::BAD_REQUEST, "current password is required").into_response();
        };
        // The sign-in page's gate and lockout: argon2 saturates a core, and this
        // route is reachable by anyone holding a session.
        if let Err(refused) = crate::auth::confirm_password(&app, client_ip(&headers, peer.ip()), offered) {
            return refused.into_response();
        }
    }
    // Set when the password changed, so the caller receives a fresh session rather
    // than being logged out by their own change.
    // Owned before the first await: the request body is borrowed by `map`, and a
    // reference into it cannot cross into a blocking task.
    // The proof is dropped here: it was verified above and has no stored form.
    let entries: Vec<(String, String)> = map
        .iter()
        .filter(|(key, _)| key.as_str() != CURRENT_PASSWORD)
        .map(|(key, value)| (key.clone(), value.as_str().unwrap_or_default().to_owned()))
        .collect();
    // The whole patch is one write. A changed credential ends every existing
    // session in it, and the caller receives a replacement below.
    let credential = entries.iter().any(|(key, _)| CREDENTIAL_SETTINGS.contains(&key.as_str()));
    let stored = storage(&app, move |db| {
        let mut rows = Vec::with_capacity(entries.len());
        for (key, value) in entries {
            // The password is stored as its hash, under the hash's own key.
            if key == "admin_password" {
                rows.push(("admin_password_hash".to_owned(), hash_password(&value)?));
            } else {
                rows.push((key, value));
            }
        }
        db.set_all(rows, credential, clock::now())
    })
    .await;
    if let Err(e) = stored {
        return fail(e);
    }
    let mut reissued = String::new();
    if credential {
        let (issue_app, issue_headers) = (app.clone(), headers.clone());
        let issued = tokio::task::spawn_blocking(move || issue_session(&issue_app, &issue_headers))
            .await
            .unwrap_or_else(|e| Err(anyhow::anyhow!("数据库任务失败：{e}")));
        match issued {
            Ok(cookie) => {
                // The operator has chosen a credential; the one-time bootstrap
                // file has served its purpose and must not remain on disk.
                app.discard_bootstrap_credential();
                reissued = cookie;
            }
            Err(e) => return fail(e),
        }
    }
    invalidate_snapshot(&app);
    with_cookies(Json(json!({"ok": true})), [reissued])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::me;
    use crate::api::tests::{app, peer};
    use crate::auth::{random_token, sha256};
    use axum::http::header;

    #[tokio::test]
    async fn public_default_view_is_validated_and_exposed() {
        let app = std::sync::Arc::new(app());
        let Json(initial) = me(State(app.clone()), HeaderMap::new()).await;
        assert_eq!(initial["public_default_view"], "cards");
        let Json(initial_settings) = settings(Admin, State(app.clone())).await;
        assert_eq!(initial_settings["public_default_view"], "cards");
        for invalid in [json!("grid"), json!(""), json!(true)] {
            let response = save_settings(
                Admin,
                State(app.clone()),
                peer(),
                HeaderMap::new(),
                Json(json!({"public_default_view": invalid})),
            )
            .await;
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
            assert!(app.db.get("public_default_view").is_none());
        }
        let response = save_settings(
            Admin,
            State(app.clone()),
            peer(),
            HeaderMap::new(),
            Json(json!({"public_default_view":"list"})),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(app.db.get("public_default_view").as_deref(), Some("list"));
        let Json(saved) = me(State(app), HeaderMap::new()).await;
        assert_eq!(saved["public_default_view"], "list");
    }

    /// A settings write lands whole or not at all. Changing the password drops
    /// every session and places the replacement cookie on the response, so a 400
    /// raised afterwards -- on a later key, in whatever order the map iterates --
    /// would sign the admin out of every device without explanation.
    #[tokio::test]
    async fn a_settings_write_is_all_or_nothing() {
        let app = std::sync::Arc::new(app());
        app.db.set("admin_password_hash", "the-old-hash").unwrap();
        let save =
            |body: Value| save_settings(Admin, State(app.clone()), peer(), HeaderMap::new(), Json(body));

        // BTreeMap order places the password first, which is the failing case.
        let refused = save(json!({"admin_password": "a-long-enough-one", "retention_days": "abc"})).await;
        assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
        assert_eq!(app.db.get("admin_password_hash").as_deref(), Some("the-old-hash"));

        // A correctly named key carrying the wrong type is refused rather than
        // discarded while the response reports success.
        let refused = save(json!({"public_page": false})).await;
        assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
        assert_eq!(app.db.get("public_page"), None);

        let saved = save(json!({"public_page": "off", "retention_days": "7"})).await;
        assert_eq!(saved.status(), StatusCode::OK);
        assert_eq!(app.db.get("retention_days").as_deref(), Some("7"));
    }

    /// Both halves of the local credential are proven with the password being
    /// replaced. A session is not that proof: one left open on an unattended
    /// machine would otherwise be enough to take the account over.
    #[tokio::test]
    async fn changing_a_credential_requires_the_current_password() {
        let app = std::sync::Arc::new(app());
        app.db.set("admin_password_hash", &hash_password("the-current-password").unwrap()).unwrap();
        let save = |body: Value| {
            let app = app.clone();
            async move {
                save_settings(Admin, axum::extract::State(app), peer(), HeaderMap::new(), Json(body)).await
            }
        };

        for key in ["admin_password", "admin_username"] {
            let value = if key == "admin_password" { "a-long-enough-password" } else { "operator" };
            let missing = save(json!({key: value})).await;
            assert_eq!(missing.status(), StatusCode::BAD_REQUEST, "{key} without proof");

            let wrong = save(json!({key: value, "current_password": "not-the-password"})).await;
            assert_eq!(wrong.status(), StatusCode::FORBIDDEN, "{key} with the wrong proof");
        }
        // Nothing was written by either refusal.
        assert_eq!(app.db.get("admin_username"), None);
        assert!(crate::auth::password_matches(&app, "the-current-password"));

        // An empty proof is refused by validation rather than reaching argon2.
        let empty = save(json!({"admin_password": "a-long-enough-password", "current_password": ""})).await;
        assert_eq!(empty.status(), StatusCode::BAD_REQUEST);

        // Settings that are not the credential need no proof at all.
        let ordinary = save(json!({"site_name": "romi"})).await;
        assert_eq!(ordinary.status(), StatusCode::OK);
        assert_eq!(app.db.get("site_name").as_deref(), Some("romi"));

        // With the proof, the change lands and the proof itself is not stored.
        let accepted = save(
            json!({"admin_password": "a-long-enough-password", "current_password": "the-current-password"}),
        )
        .await;
        assert_eq!(accepted.status(), StatusCode::OK);
        assert!(crate::auth::password_matches(&app, "a-long-enough-password"));
        assert_eq!(app.db.get("current_password"), None, "the proof has no stored form");
    }

    /// A wrong current password is a sign-in failure: a lifted session must not
    /// be an unthrottled way to guess the password. Once locked out, even the
    /// right password is refused, as it is on the sign-in page.
    #[tokio::test]
    async fn wrong_current_passwords_lock_the_client_out_like_sign_ins() {
        let app = std::sync::Arc::new(app());
        app.db.set("admin_password_hash", &hash_password("the-current-password").unwrap()).unwrap();
        let save = |proof: &'static str| {
            let app = app.clone();
            let body = json!({"admin_username": "operator", "current_password": proof});
            async move { save_settings(Admin, State(app), peer(), HeaderMap::new(), Json(body)).await }
        };
        for _ in 0..5 {
            assert_eq!(save("not-the-password").await.status(), StatusCode::FORBIDDEN);
        }
        assert_eq!(save("the-current-password").await.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(app.db.get("admin_username"), None, "nothing changed while locked out");
        assert!(app.throttle.locked(peer().0.ip()), "the same counter the sign-in page reads");
    }

    #[tokio::test]
    async fn changing_the_password_kills_other_sessions_but_not_the_caller() {
        let app = std::sync::Arc::new(app());
        app.db.set("admin_password_hash", &hash_password("the-current-password").unwrap()).unwrap();
        let stale = random_token();
        app.db.create_session(&sha256(&stale), clock::now() + 3_600).unwrap();

        let body = Json(
            json!({"admin_password": "a-long-enough-password", "current_password": "the-current-password"}),
        );
        let response =
            save_settings(Admin, axum::extract::State(app.clone()), peer(), HeaderMap::new(), body).await;

        assert!(!app.db.session_valid(&sha256(&stale)), "sessions must not outlive the old password");

        // The caller receives a replacement rather than being logged out by its
        // own password change.
        let cookie = response
            .headers()
            .get(axum::http::header::SET_COOKIE)
            .expect("a replacement session")
            .to_str()
            .unwrap();
        let token = cookie.split(';').next().unwrap().split('=').nth(1).unwrap();
        assert!(app.db.session_valid(&sha256(token)), "the replacement session must work");
    }

    /// The panel hides the delete button on the caller's own row, so the mark is
    /// all that prevents an admin from signing themselves out.
    #[tokio::test]
    async fn the_session_list_marks_the_caller_and_hides_expired_rows() {
        let app = std::sync::Arc::new(app());
        let (mine, theirs, stale) = (random_token(), random_token(), random_token());
        let now = clock::now();
        app.db.create_session(&sha256(&mine), now + 3_600).unwrap();
        app.db.create_session(&sha256(&theirs), now + 7_200).unwrap();
        app.db.create_session(&sha256(&stale), now - 1).unwrap();

        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, format!("monitor_session={mine}").parse().unwrap());
        let body = axum::body::to_bytes(
            sessions(Admin, axum::extract::State(app.clone()), headers).await.into_body(),
            usize::MAX,
        )
        .await
        .unwrap();
        let rows: Vec<Value> = serde_json::from_slice(&body).unwrap();

        assert_eq!(rows.len(), 2, "an expired session is not a session");
        assert_eq!(rows[0]["id"], sha256(&theirs), "newest first");
        assert_eq!(rows[0]["current"], false);
        assert_eq!(rows[1]["id"], sha256(&mine));
        assert_eq!(rows[1]["current"], true, "the caller's own row must be marked");
        assert_eq!(rows[1]["created_at"].as_i64().unwrap(), now + 3_600 - 14 * 86_400);

        delete_session(Admin, axum::extract::State(app.clone()), Path(sha256(&theirs))).await;
        assert!(!app.db.session_valid(&sha256(&theirs)), "the deleted device is signed out");
        assert!(app.db.session_valid(&sha256(&mine)), "and nobody else is");
    }

    #[tokio::test]
    async fn a_short_password_is_refused_and_changes_nothing() {
        let app = std::sync::Arc::new(app());
        let live = random_token();
        app.db.create_session(&sha256(&live), clock::now() + 3_600).unwrap();

        let body = Json(json!({"admin_password": "short"}));
        let response =
            save_settings(Admin, axum::extract::State(app.clone()), peer(), HeaderMap::new(), body).await;

        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert!(app.db.get("admin_password_hash").is_none(), "the password must not have changed");
        assert!(app.db.session_valid(&sha256(&live)), "a rejected change must not log anyone out");
    }

    /// Housekeeping clamps whatever it finds, so an unparsable value is not an
    /// error downstream: it silently means 7 days, in a field still displaying
    /// what was entered.
    #[tokio::test]
    async fn a_retention_window_that_would_never_apply_is_refused() {
        let app = std::sync::Arc::new(app());
        let put = |v: &str| {
            save_settings(
                Admin,
                State(app.clone()),
                peer(),
                HeaderMap::new(),
                Json(json!({"retention_days": v.to_owned()})),
            )
        };
        for junk in ["", "abc", "0", "-1", "9999"] {
            assert_eq!(put(junk).await.status(), StatusCode::BAD_REQUEST, "{junk:?}");
        }
        assert!(app.db.get("retention_days").is_none(), "a refused window must not be stored");
        assert_eq!(put("7").await.status(), StatusCode::OK);
        assert_eq!(app.db.get("retention_days").as_deref(), Some("7"));
    }

    /// What `settings` returns must be what `save_settings` accepts. The panel
    /// echoes the whole form back and the write is all-or-nothing, so one key
    /// returned in a form the write refuses fails the entire page, naming a field
    /// that was never edited.
    #[tokio::test]
    async fn a_fresh_hub_answers_settings_that_it_will_take_back() {
        let app = std::sync::Arc::new(app());
        let Json(read) = settings(Admin, State(app.clone())).await;
        assert_eq!(read["retention_days"], "30", "the default belongs in the answer, not in each caller");

        // Exactly what the panel sends, on a hub where nothing was ever set.
        let echoed = json!({
            "site_name": read["site_name"],
            "retention_days": read["retention_days"],
            "online_grace_minutes": read["online_grace_minutes"],
            "maintenance_days": read["maintenance_days"],
            "public_page": "on",
            "notify_grace": read["notify_grace"],
            "notify_traffic": read["notify_traffic"],
            "notify_expiry": read["notify_expiry"],
            "notify_login": read["notify_login"],
            "notify_telegram_chat": read["notify_telegram_chat"],
            "notify_telegram_text": read["notify_telegram_text"],
            "notify_webhook_body": read["notify_webhook_body"],
        });
        assert_eq!(
            save_settings(Admin, State(app.clone()), peer(), HeaderMap::new(), Json(echoed)).await.status(),
            StatusCode::OK,
            "a fresh hub's own settings must survive a round trip"
        );
        assert_eq!(app.db.retention_days(), 30, "and the stored window is the one that was shown");
    }

    #[tokio::test]
    async fn changing_the_password_removes_the_bootstrap_credential_file() {
        use std::os::unix::fs::PermissionsExt;

        let directory = std::env::temp_dir().join(format!(
            "romi-bootstrap-remove-{}",
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join("bootstrap-password");
        std::fs::write(&path, "one-time-secret\n").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();

        let mut app = app();
        app.bootstrap_password_file = Some(path.clone());
        // The real shape of this moment: the operator replaces the generated
        // bootstrap password, and proves it with the one they were handed.
        app.db.set("admin_password_hash", &hash_password("one-time-secret").unwrap()).unwrap();
        let app = std::sync::Arc::new(app);
        let response = save_settings(
            Admin,
            State(app.clone()),
            peer(),
            HeaderMap::new(),
            Json(json!({"admin_password": "a-long-enough-one", "current_password": "one-time-secret"})),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert!(!path.exists(), "the one-time bootstrap credential must be removed");
        assert!(app.db.get("admin_password_hash").unwrap().starts_with("$argon2"));
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[tokio::test]
    async fn settings_never_hand_back_a_secret() {
        let app = app();
        app.db.set("notify_telegram_token", "123:bot-secret").unwrap();
        app.db.set("notify_webhook_url", "https://hooks.example/url-secret").unwrap();
        app.db.set("notify_webhook_headers", "Authorization: header-secret").unwrap();

        let Json(body) = settings(Admin, axum::extract::State(std::sync::Arc::new(app))).await;
        assert_eq!(body["notify_telegram_token_set"], true);
        assert_eq!(body["notify_webhook_url_set"], true);
        assert!(body.get("notify_telegram_token").is_none());
        for secret in ["bot-secret", "url-secret", "header-secret"] {
            assert!(!body.to_string().contains(secret), "{secret}");
        }
    }

    /// A site with no name of its own is `romi` wherever the name is shown. An
    /// empty or blank name is no name, and neither is `Monitor`: the settings
    /// form used to fill that in by itself and save it with every other change.
    #[tokio::test]
    async fn a_site_without_a_name_is_romi_wherever_it_is_shown() {
        let app = std::sync::Arc::new(app());
        for stored in [None, Some(""), Some("   "), Some("Monitor")] {
            if let Some(value) = stored {
                app.db.set("site_name", value).unwrap();
            }
            let Json(seen) = me(State(app.clone()), HeaderMap::new()).await;
            assert_eq!(seen["site_name"], "romi", "the page, with {stored:?} stored");
            let Json(form) = settings(Admin, State(app.clone())).await;
            assert_eq!(form["site_name"], "romi", "the settings form, with {stored:?} stored");
            assert_eq!(app.db.site_name(), "romi", "notifications, with {stored:?} stored");
        }
        app.db.set("site_name", " Tokyo fleet ").unwrap();
        let Json(seen) = me(State(app.clone()), HeaderMap::new()).await;
        assert_eq!(seen["site_name"], "Tokyo fleet");
    }

    /// The maintenance schedule counts from when it was chosen. Saving the form
    /// again with the same period is not choosing it again: a hub whose settings
    /// are saved often would otherwise never reach its maintenance.
    #[tokio::test]
    async fn saving_the_same_maintenance_period_does_not_restart_its_clock() {
        let app = std::sync::Arc::new(app());
        let save =
            |body: Value| save_settings(Admin, State(app.clone()), peer(), HeaderMap::new(), Json(body));
        let last = || app.db.get("maintenance_last");

        assert_eq!(save(json!({"maintenance_days": "30"})).await.status(), StatusCode::OK);
        assert!(last().is_some(), "a schedule that was just chosen starts counting");

        app.db.set("maintenance_last", "1000").unwrap();
        assert_eq!(save(json!({"maintenance_days": "30", "site_name": "x"})).await.status(), StatusCode::OK);
        assert_eq!(last().as_deref(), Some("1000"), "the same period keeps its clock");

        assert_eq!(save(json!({"maintenance_days": "7"})).await.status(), StatusCode::OK);
        assert_ne!(last().as_deref(), Some("1000"), "a changed period starts over");
    }
}
