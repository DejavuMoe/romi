//! The panel and public-status HTTP surface.

use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};

use crate::auth::authed;
use crate::Shared;

mod data;
mod history;
mod live;
mod nodes;
mod origin;
mod probes;
mod register;
mod settings;
mod site;

pub use data::*;
pub use history::*;
pub use live::*;
pub use nodes::*;
pub use origin::*;
pub use probes::*;
pub use register::*;
pub use settings::*;
pub use site::*;

/// Present only on requests carrying a valid session. Handlers taking it cannot
/// be reached unauthenticated, so the check cannot be omitted.
pub struct Admin;

impl FromRequestParts<Shared> for Admin {
    type Rejection = StatusCode;

    async fn from_request_parts(parts: &mut Parts, app: &Shared) -> Result<Self, Self::Rejection> {
        if authed(app, &parts.headers) {
            Ok(Admin)
        } else {
            Err(StatusCode::UNAUTHORIZED)
        }
    }
}

fn fail(e: impl std::fmt::Display) -> Response {
    (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response()
}

fn bad(message: &str) -> Response {
    (StatusCode::BAD_REQUEST, message.to_owned()).into_response()
}

/// Runs one storage call on a blocking thread.
///
/// Every write waits for the writer thread's commit, and during a maintenance
/// operation it waits for the barrier; a history read waits for a free connection.
/// None of that belongs on a Tokio core worker, so the mutation routes hand the
/// call to `spawn_blocking` the same way the history and data-page routes already
/// do. Indexed point reads (`Db::get`, `Db::session_valid`) stay inline: they are
/// single-row lookups on a pool that short work does not queue behind.
async fn storage<T, F>(app: &Shared, f: F) -> Result<T, anyhow::Error>
where
    T: Send + 'static,
    F: FnOnce(&crate::db::Db) -> Result<T, anyhow::Error> + Send + 'static,
{
    let db = app.db.clone();
    match tokio::task::spawn_blocking(move || f(&db)).await {
        Ok(outcome) => outcome,
        Err(e) => Err(anyhow::anyhow!("数据库任务失败：{e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{Db, Node};
    use crate::App;
    use axum::extract::{ConnectInfo, State};
    use axum::http::{header, HeaderMap};
    use axum::Json;
    use serde_json::{json, Value};

    pub(super) fn domain_headers() -> HeaderMap {
        HeaderMap::from_iter([
            (header::HOST, "monitor.example.com".parse().unwrap()),
            (header::HeaderName::from_static("x-forwarded-proto"), "https".parse().unwrap()),
        ])
    }

    pub(super) fn app() -> App {
        App::for_test(Db::open(":memory:").unwrap())
    }

    /// A direct client, so `client_ip` is this address and the lockout counts it.
    pub(super) fn peer() -> ConnectInfo<std::net::SocketAddr> {
        ConnectInfo("198.51.100.20:40000".parse().unwrap())
    }

    #[tokio::test]
    async fn private_defaults_and_theme_denials_are_enforced_at_the_api() {
        let app = std::sync::Arc::new(app());
        assert!(!app.public_page());
        assert_eq!(nodes(State(app.clone()), HeaderMap::new()).await.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(stream_audience(&app, None), None);
        {
            let key = "public_page";
            assert!(setting_error(&app, key, &json!("yes")).is_some());
            assert!(setting_error(&app, key, &json!("on")).is_none());
            assert!(setting_error(&app, key, &json!("off")).is_none());
        }
        let created = create_node(
            Admin,
            State(app.clone()),
            domain_headers(),
            Ok(Json(serde_json::from_value(json!({"name": "private"})).unwrap())),
        )
        .await;
        assert_eq!(created.headers().get(header::CACHE_CONTROL).unwrap(), "no-store");
        let body = axum::body::to_bytes(created.into_body(), 4096).await.unwrap();
        let issued: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(app.db.node_by_token(issued["token"].as_str().unwrap()).unwrap(), issued["id"].as_i64());
        assert!(app.db.node(issued["id"].as_i64().unwrap()).unwrap().unwrap().public);
    }

    pub(super) fn node(app: &App, name: &str, public: bool) -> i64 {
        app.db
            .create_node(
                &Node { name: name.into(), public, remark: "secret note".into(), ..Default::default() },
                &format!("token-of-{name}"),
            )
            .unwrap()
    }
}
