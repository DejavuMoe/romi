//! Request-origin checks: cross-origin write refusal and the HTTPS-domain provisioning gate.

use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use tracing::debug;

use crate::{App, Shared};

/// Names all three causes. A reverse proxy that does not preserve Host forwards
/// its own upstream address, which is an IP and therefore never an https domain
/// entry, while the admin reading this is already on the domain -- so the first
/// clause alone would point them in the wrong direction. The third is `--site`,
/// the one input to this decision that nothing about the request reveals: a hub
/// started with `--site https://198.51.100.7` refuses every provisioning call
/// from an otherwise valid https domain entry. `main` warns about that at
/// startup; this is for whoever reads the panel rather than the journal.
pub(super) const PROVISIONING_DENIED: &str = "请通过 HTTPS 域名访问面板后添加或安装节点；\
     如果已经是域名访问，检查反向代理是否透传了 Host 与 X-Forwarded-Proto（见部署文档的反向代理一节）；\
     两者都没问题就检查 hub 的启动参数 --site，它必须是 https:// 加域名，不能是 IP、不能带路径";

pub(crate) fn https_domain(site: &str) -> Option<reqwest::Url> {
    let url = reqwest::Url::parse(site).ok()?;
    (url.scheme() == "https"
        && url.domain().is_some_and(|d| d != "localhost" && !d.ends_with(".localhost"))
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

/// The serialized origin (`scheme://host[:port]`, default port omitted) of a
/// URL or `Origin` value, or `None` when it has none -- including the opaque
/// `null` a browser sends from a sandboxed frame or a `data:` page.
fn serialized_origin(value: &str) -> Option<String> {
    let origin = reqwest::Url::parse(value).ok()?.origin();
    origin.is_tuple().then(|| origin.ascii_serialization())
}

/// Whether the request's `Origin`, when it carries one, is one of `expected`.
/// A request without the header passes: only a browser sends it, and a browser
/// sends it on every cross-origin write, so its absence is a same-origin
/// navigation, an older browser relying on `SameSite`, or a non-browser client
/// that has to hold the session cookie itself.
fn origin_allowed(headers: &HeaderMap, expected: &[&str]) -> bool {
    headers.get(header::ORIGIN).is_none_or(|origin| {
        origin
            .to_str()
            .ok()
            .and_then(serialized_origin)
            .is_some_and(|origin| expected.contains(&origin.as_str()))
    })
}

/// The origin this request was addressed to: its Host, under the scheme the
/// trusted proxy reports, or `--site`'s scheme without one, or plain http for a
/// hub answering directly.
fn request_origin(app: &App, headers: &HeaderMap) -> Option<String> {
    let host = headers.get(header::HOST)?.to_str().ok()?;
    let scheme = crate::forwarded_proto(headers).unwrap_or(if app.site.starts_with("https://") {
        "https"
    } else {
        "http"
    });
    if !matches!(scheme, "http" | "https") {
        return None;
    }
    serialized_origin(&format!("{scheme}://{host}"))
}

/// Whether a request carrying the session cookie may act on it: it sent no
/// `Origin`, or the one it sent is this request's own origin or `--site`'s.
///
/// `SameSite=Lax` keeps the cookie off cross-site subrequests, but not off
/// same-site ones: a page on a sibling subdomain, or another service on the
/// same host under a different port, is the same site and would otherwise
/// drive the panel with the operator's session.
pub(crate) fn same_origin(app: &App, headers: &HeaderMap) -> bool {
    let own = request_origin(app, headers);
    let site = serialized_origin(&app.site);
    let expected: Vec<&str> = own.iter().chain(site.iter()).map(String::as_str).collect();
    origin_allowed(headers, &expected)
}

/// Refuses a cookie-authenticated write from another origin before it reaches
/// a handler. Applied to `/api/*` except `/api/agent/*`, whose callers present
/// a bearer token rather than a cookie and are not browsers; reads are left to
/// the handlers, which return nothing a cross-origin page can read.
pub async fn reject_cross_origin_writes(
    State(app): State<Shared>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let path = request.uri().path();
    let write = !matches!(
        *request.method(),
        axum::http::Method::GET | axum::http::Method::HEAD | axum::http::Method::OPTIONS
    );
    if write
        && path.starts_with("/api/")
        && !path.starts_with("/api/agent/")
        && !same_origin(&app, request.headers())
    {
        debug!(
            "refused {} {path}: Origin {:?} is not this hub's",
            request.method(),
            request.headers().get(header::ORIGIN)
        );
        return (StatusCode::FORBIDDEN, "cross-origin request refused").into_response();
    }
    next.run(request).await
}

/// Host and the proxy's scheme describe this request; --site must not turn an IP
/// entry point into a domain entry point. The listener remains behind the trusted
/// reverse proxy, which must preserve Host and set X-Forwarded-Proto.
///
/// Every refusal names which half failed. Without that, a proxy configured with a
/// bare `proxy_pass` -- nginx then forwards `Host: 127.0.0.1:28080`, as does
/// Apache under its default `ProxyPreserveHost Off` -- is indistinguishable from
/// a genuine IP entry point: provisioning stops working across an upgrade, the
/// message implicates the address bar, and nothing records the header actually
/// responsible.
pub(super) fn provisioning_allowed(app: &App, headers: &HeaderMap) -> bool {
    let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) else {
        debug!("provisioning refused: the request carries no readable Host header");
        return false;
    };
    let forwarded = crate::forwarded_proto(headers);
    let https = forwarded.map_or_else(|| app.site.starts_with("https://"), |scheme| scheme == "https");
    if !https || (!app.site.is_empty() && https_domain(&app.site).is_none()) {
        debug!(
            "provisioning refused: not an https domain entry (X-Forwarded-Proto={forwarded:?}, --site={:?}); \
             a TLS-terminating proxy has to send X-Forwarded-Proto: https",
            app.site
        );
        return false;
    }
    let Some(url) = https_domain(&format!("https://{host}")) else {
        debug!(
            "provisioning refused: Host {host:?} is not an https domain entry; a reverse proxy that does \
             not preserve Host sends its own upstream address here -- nginx needs \
             `proxy_set_header Host $host`, Apache `ProxyPreserveHost On`"
        );
        return false;
    };
    let expected = url.origin().ascii_serialization();
    let allowed = origin_allowed(headers, &[expected.as_str()]);
    if !allowed {
        debug!("provisioning refused: Origin {:?} is not {expected}", headers.get(header::ORIGIN));
    }
    allowed
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::tests::{app, domain_headers};
    use crate::api::{agent_register, create_node, open_register, Admin};
    use axum::extract::ConnectInfo;
    use axum::Json;
    use serde_json::json;

    #[tokio::test]
    async fn provisioning_requires_the_current_https_domain_entry() {
        let no_site = app();
        let mut state = app();
        state.site = "https://monitor.example.com".into();
        let app = std::sync::Arc::new(state);
        let good = domain_headers();
        assert!(provisioning_allowed(&app, &good));
        let mut plain = good.clone();
        plain.insert("x-forwarded-proto", "http".parse().unwrap());
        assert!(
            !provisioning_allowed(&app, &plain),
            "--site cannot override an explicitly plaintext request"
        );
        for host in ["127.0.0.1:9911", "[::1]:9911", "198.51.100.1", "2130706433", "localhost"] {
            let mut headers = good.clone();
            headers.insert(header::HOST, host.parse().unwrap());
            let node = serde_json::from_value(json!({"name":"blocked"})).unwrap();
            assert_eq!(
                create_node(Admin, State(app.clone()), headers.clone(), Ok(Json(node))).await.status(),
                StatusCode::FORBIDDEN
            );
            assert_eq!(
                open_register(Admin, State(app.clone()), headers.clone()).await.status(),
                StatusCode::FORBIDDEN
            );
            assert_eq!(
                agent_register(
                    State(app.clone()),
                    ConnectInfo("127.0.0.1:1".parse().unwrap()),
                    headers,
                    "blocked".into()
                )
                .await
                .status(),
                StatusCode::FORBIDDEN
            );
        }
        let mut headers = good.clone();
        headers.insert(header::ORIGIN, "http://127.0.0.1:9911".parse().unwrap());
        assert!(!provisioning_allowed(&app, &headers));
        assert!(app.db.nodes().unwrap().is_empty());
        assert!(app.db.get("register_key").is_none());
        headers = good;
        headers.remove("x-forwarded-proto");
        assert!(!provisioning_allowed(&no_site, &headers));
        for site in [
            "http://monitor.example.com",
            "https://198.51.100.1",
            "https://user@monitor.example.com",
            "https://monitor.example.com/path",
        ] {
            assert!(https_domain(site).is_none());
        }
    }

    #[test]
    fn an_origin_must_be_the_one_the_request_was_addressed_to() {
        let with = |site: &str, pairs: &[(&str, &str)]| {
            let app = App { site: site.into(), ..app() };
            let headers =
                HeaderMap::from_iter(pairs.iter().map(|(k, v)| {
                    (header::HeaderName::from_bytes(k.as_bytes()).unwrap(), v.parse().unwrap())
                }));
            same_origin(&app, &headers)
        };
        let proxied = [("host", "monitor.example.com"), ("x-forwarded-proto", "https")];
        let from = |origin: &'static str| {
            let mut pairs = proxied.to_vec();
            pairs.push(("origin", origin));
            pairs
        };

        // No Origin: left to SameSite.
        assert!(with("", &proxied));
        assert!(with("", &[]));
        // The request's own origin, default port written or not.
        assert!(with("", &from("https://monitor.example.com")));
        assert!(with("", &from("https://monitor.example.com:443")));
        assert!(with("", &from("https://MONITOR.example.com")));
        // Another scheme, port, sibling subdomain or the opaque origin is not.
        for origin in [
            "http://monitor.example.com",
            "https://monitor.example.com:8443",
            "https://evil.example.com",
            "null",
            "not a url",
        ] {
            assert!(!with("", &from(origin)), "{origin}");
        }
        // Without a forwarded scheme the --site scheme applies, then plain http.
        let direct = [("host", "127.0.0.1:28080"), ("origin", "http://127.0.0.1:28080")];
        assert!(with("", &direct));
        assert!(!with("https://monitor.example.com", &direct));
        // --site's own origin is accepted as well, for a proxy that rewrites Host.
        let rewritten = [
            ("host", "127.0.0.1:28080"),
            ("x-forwarded-proto", "https"),
            ("origin", "https://monitor.example.com"),
        ];
        assert!(with("https://monitor.example.com", &rewritten));
        assert!(!with("", &rewritten));
        // An Origin with no Host to compare it with is refused.
        assert!(!with("", &[("origin", "https://monitor.example.com")]));
    }
}
