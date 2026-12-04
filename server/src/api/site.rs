//! Identity, health and Agent distribution routes.

use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::auth::authed;
use crate::Shared;

use super::provisioning_allowed;

pub async fn me(State(app): State<Shared>, headers: HeaderMap) -> Json<Value> {
    Json(json!({
        "authed": authed(&app, &headers),
        "site_name": app.db.get("site_name").unwrap_or_else(|| "Monitor".into()),
        "public_page": app.public_page(),
        "public_default_view": app.db.get("public_default_view").filter(|v| v == "list").unwrap_or_else(|| "cards".into()),
        "can_provision": provisioning_allowed(&app, &headers),
        // The hub's own public URL when one was given, which is what belongs in an
        // install command -- not whichever address this
        // browser used, which behind a proxy may be a loopback port. Empty by
        // default, in which case the browser's address is the only one available
        // and the panel falls back to its own origin.
        "site": app.site,
        // Public, non-secret distribution identity. The panel uses this to
        // avoid offering an install command while the Hub has no validated
        // Agent artifact to serve.
        "distribution": app.distribution.as_ref().map(|d| json!({
            "version": d.version,
            "architecture": d.architecture,
            "target": d.target,
        })),
    }))
}

/// A cheap liveness/readiness result for the installer and reverse proxy.
/// It performs a single trivial query through the reader pool and confirms
/// the writer queue is still accepting; it never scans telemetry, never reads
/// a setting, and carries no credential or build information.
pub async fn healthz(State(app): State<Shared>) -> Response {
    let body =
        if app.db.health().is_ok() { json!({"status": "ok"}) } else { json!({"status": "unavailable"}) };
    let status = if body["status"] == "ok" { StatusCode::OK } else { StatusCode::SERVICE_UNAVAILABLE };
    let mut response = ([(header::CACHE_CONTROL, "no-store")], Json(body)).into_response();
    *response.status_mut() = status;
    response
}

/// Public metadata for the configured Agent distribution.
#[derive(Deserialize, Default)]
pub struct DistributionQuery {
    target: Option<String>,
}

pub async fn agent_distribution(
    State(app): State<Shared>,
    Query(query): Query<DistributionQuery>,
) -> Response {
    let Some(distribution) = &app.distribution else {
        return crate::distribution_unavailable();
    };
    let Some(distribution) =
        distribution.select(query.target.as_deref().unwrap_or(distribution.target.as_str()))
    else {
        return (StatusCode::NOT_FOUND, "no such romi Agent target").into_response();
    };
    (
        [
            (header::CACHE_CONTROL, "no-store".to_owned()),
            (header::CONTENT_TYPE, "application/json".to_owned()),
        ],
        Json(distribution.metadata()),
    )
        .into_response()
}

/// The romi Agent installer embedded in this Hub build. It is served only when
/// a local distribution has passed startup validation; it contains no mutable
/// URL and fetches the exact version advertised by this same Hub.
pub async fn agent_install_script(State(app): State<Shared>) -> Response {
    if app.distribution.is_none() {
        return crate::distribution_unavailable();
    }
    (
        [
            (header::CACHE_CONTROL, "no-store".to_owned()),
            (header::CONTENT_TYPE, "text/x-shellscript; charset=utf-8".to_owned()),
            (header::CONTENT_DISPOSITION, "inline; filename=\"install.sh\"".to_owned()),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_owned()),
        ],
        crate::distribution::INSTALL_SCRIPT,
    )
        .into_response()
}

/// The immutable versioned Agent binary URL. The bytes were validated and
/// loaded at startup, so this route never performs a file or network lookup.
pub async fn agent_binary(
    State(app): State<Shared>,
    Path((version, arch)): Path<(String, String)>,
) -> Response {
    let Some(distribution) = &app.distribution else {
        return crate::distribution_unavailable();
    };
    let Some(distribution) = distribution.select(&arch) else {
        return (StatusCode::NOT_FOUND, "no such romi Agent target").into_response();
    };
    if version != distribution.version {
        return (StatusCode::NOT_FOUND, "no such romi Agent artifact").into_response();
    }
    let bytes = distribution.binary();
    let length = bytes.len().to_string();
    (
        [
            (header::CACHE_CONTROL, "public, max-age=31536000, immutable".to_owned()),
            (header::CONTENT_TYPE, "application/octet-stream".to_owned()),
            (header::CONTENT_LENGTH, length),
            (header::ETAG, format!("\"{}\"", distribution.sha256)),
            (header::HeaderName::from_static("x-romi-agent-version"), distribution.version.clone()),
            (header::HeaderName::from_static("x-romi-agent-sha256"), distribution.sha256.clone()),
        ],
        bytes,
    )
        .into_response()
}

/// The pre-release architecture-only alias is deliberately not served. A
/// missing distribution still answers 503 so the disabled state is uniform;
/// with a distribution configured callers are told to use the versioned URL.
pub async fn agent_binary_alias(State(app): State<Shared>, Path(_arch): Path<String>) -> Response {
    if app.distribution.is_none() {
        return crate::distribution_unavailable();
    }
    (StatusCode::NOT_FOUND, "use the versioned Agent URL /agent/vX.Y.Z/<target>").into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::tests::app;

    #[tokio::test]
    async fn healthz_reports_closed_storage_as_unavailable() {
        let app = std::sync::Arc::new(app());
        assert_eq!(healthz(State(app.clone())).await.status(), StatusCode::OK);
        app.db.close().unwrap();
        let response = healthz(State(app.clone())).await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn distribution_routes_are_disabled_until_validated_and_then_versioned() {
        let disabled = std::sync::Arc::new(app());
        assert_eq!(
            agent_distribution(State(disabled.clone()), Query(DistributionQuery::default())).await.status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(
            agent_install_script(State(disabled.clone())).await.status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(
            agent_binary_alias(State(disabled.clone()), Path("x86_64".into())).await.status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(
            agent_binary(State(disabled), Path(("0.1.0".into(), crate::distribution::TARGET.into())))
                .await
                .status(),
            StatusCode::SERVICE_UNAVAILABLE
        );

        let mut configured = app();
        configured.distribution =
            Some(crate::distribution::Distribution::test_fixture("0.1.0", b"agent-bytes"));
        let configured = std::sync::Arc::new(configured);

        let metadata =
            agent_distribution(State(configured.clone()), Query(DistributionQuery::default())).await;
        assert_eq!(metadata.status(), StatusCode::OK);
        let body = axum::body::to_bytes(metadata.into_body(), usize::MAX).await.unwrap();
        let value: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["version"], "0.1.0");
        assert_eq!(value["download"], format!("/agent/v0.1.0/{}", crate::distribution::TARGET));
        assert!(value.get("path").is_none(), "filesystem paths must never be exposed");

        let script = agent_install_script(State(configured.clone())).await;
        assert_eq!(script.status(), StatusCode::OK);
        let script = axum::body::to_bytes(script.into_body(), usize::MAX).await.unwrap();
        let script = std::str::from_utf8(&script).unwrap();
        assert!(script.contains("romi-agent"));
        assert!(!script.contains("api.github.com"));
        assert!(!script.contains("/releases/download/"));

        let binary = agent_binary(
            State(configured.clone()),
            Path(("0.1.0".into(), crate::distribution::TARGET.into())),
        )
        .await;
        assert_eq!(binary.status(), StatusCode::OK);
        assert_eq!(
            axum::body::to_bytes(binary.into_body(), usize::MAX).await.unwrap(),
            b"agent-bytes".as_slice()
        );
        assert_eq!(
            agent_binary(State(configured.clone()), Path(("0.1.1".into(), "x86_64".into()))).await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            agent_binary(State(configured.clone()), Path(("0.1.0".into(), "aarch64".into()))).await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            agent_binary_alias(State(configured), Path("x86_64".into())).await.status(),
            StatusCode::NOT_FOUND,
            "the mutable architecture-only alias is never served"
        );
    }
}
