//! romi-hub: collects reports from romi agents and serves the panel.
//!
//! No configuration is required to start. Everything beyond the listen address
//! and the database path is configured in the panel and stored in the embedded
//! DuckDB database, leaving no config file to track and no secrets in plaintext
//! TOML. The storage design is documented in `docs/storage.md`.

mod agent_ws;
mod api;
mod auth;
mod clock;
mod db;
mod distribution;
mod frontend;
mod geo;
mod notify;

use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::Write;
use std::net::{IpAddr, SocketAddr};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path as StdPath, PathBuf};
use std::sync::{Arc, Mutex, RwLock};

use anyhow::{Context, Result};
use axum::http::{Extensions, HeaderMap, StatusCode, Version};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::Router;
use tokio::signal::unix::{signal, SignalKind};
use tower_http::compression::Predicate;
use tracing::{info, warn};

use agent_ws::Agent;
use clock::Date;
use db::Db;
use distribution::Distribution;

pub type Shared = Arc<App>;

pub struct App {
    pub geo: geo::Geo,
    pub db: Db,
    /// Every connected agent: its outbound channel, the session that opened it,
    /// and its independently locked report state. The map lock protects only
    /// membership/lookup; a report clones the per-session handle and releases
    /// the map before any database work. See `agent_ws`.
    pub agents: RwLock<HashMap<i64, Arc<Agent>>>,
    /// Serializes map-mutating operations that also touch credentials or the
    /// database contents: activation, token rotation, node deletion and restore.
    /// It is deliberately separate from `agents`, so waiting for an in-flight
    /// report or a database write never holds the global membership lock.
    pub agents_admin: Mutex<()>,
    /// Last rendered node list per audience, `[public, admin]`, with the
    /// millisecond it was built. Shared by every browser stream so viewers do
    /// not multiply the query load. See `api::live_snapshot`.
    pub snapshot: Mutex<[api::Snapshot; 2]>,
    /// Expensive password verification is bounded per Hub instance. Keeping the
    /// permit in application state isolates independent test/runtime instances
    /// without changing the production limit.
    pub(crate) password_gate: tokio::sync::Semaphore,
    /// History-query backpressure is likewise per Hub instance. The DuckDB
    /// reader pool is owned by this App, so its admission control belongs to the
    /// same lifetime. Split `[public, admin]` for the reason the viewer seats
    /// are: sharing one pool let anonymous traffic on the status page refuse the
    /// operator's own charts. Shared handles so an admitted query can move its
    /// owned permit into the blocking scan; see `api::metrics`.
    pub(crate) history_gate: [Arc<tokio::sync::Semaphore>; 2],
    /// Public viewers cannot consume the operator's reserved stream slots.
    pub(crate) viewer_gate: [Arc<tokio::sync::Semaphore>; 2],
    /// Anonymous streams held per client, so one caller cannot take every public
    /// seat and shut the status page to everyone else. See `api::ViewerSeat`.
    pub(crate) anonymous_viewers: Mutex<std::collections::HashMap<std::net::IpAddr, usize>>,
    pub throttle: auth::Throttle,
    /// Failed agent registrations, counted separately from failed sign-ins: the
    /// two have different threat models, and a batch install run with a stale
    /// key must not lock the operator out of the panel.
    pub registrations: auth::Throttle,
    /// The one restore upload the current password was confirmed for. See
    /// `api::db_restore_authorize`.
    pub(crate) restore_upload: Mutex<Option<api::RestoreUpload>>,
    pub http: reqwest::Client,
    /// Public base URL when `--site` was given, empty otherwise. In the default
    /// case the hub is reached at whatever ip:port the browser used and the
    /// panel falls back to its own origin. Behind a reverse proxy it must be
    /// set, or a loopback listener would place 127.0.0.1 in the install commands
    /// the panel builds.
    pub site: String,
    /// Validated local Agent distribution, if the operator configured one.
    /// `None` means `/install.sh`, metadata, and binary routes all refuse.
    pub distribution: Option<Distribution>,
    /// When set, a fresh database writes the generated administrator password
    /// here instead of printing it to standard output.
    pub bootstrap_password_file: Option<PathBuf>,
    /// Alerts on their way out; see `notify::send`.
    pub notes: tokio::sync::mpsc::Sender<notify::Note>,
}

impl App {
    fn new(db: Db, site: String, data_dir: PathBuf, notes: tokio::sync::mpsc::Sender<notify::Note>) -> Self {
        Self {
            geo: geo::Geo::new(data_dir.join("GeoLite2-Country.mmdb")),
            db,
            agents: RwLock::default(),
            agents_admin: Mutex::new(()),
            snapshot: Mutex::new(Default::default()),
            password_gate: tokio::sync::Semaphore::new(auth::PASSWORD_CHECKS),
            history_gate: [
                Arc::new(tokio::sync::Semaphore::new(api::HISTORY_SLOTS)),
                Arc::new(tokio::sync::Semaphore::new(api::ADMIN_HISTORY_SLOTS)),
            ],
            viewer_gate: [
                Arc::new(tokio::sync::Semaphore::new(64)),
                Arc::new(tokio::sync::Semaphore::new(32)),
            ],
            anonymous_viewers: Mutex::default(),
            throttle: auth::Throttle::default(),
            registrations: auth::Throttle::default(),
            restore_upload: Mutex::default(),
            http: http_client().timeout(std::time::Duration::from_secs(15)).build().expect("http client"),
            site,
            distribution: None,
            bootstrap_password_file: None,
            notes,
        }
    }

    /// Remove the bootstrap credential after the administrator has chosen a
    /// password of their own. A missing file is the normal case; any other
    /// failure is logged, never fatal, because the password already changed.
    pub fn discard_bootstrap_credential(&self) {
        let Some(path) = &self.bootstrap_password_file else { return };
        match std::fs::remove_file(path) {
            Ok(()) => info!("removed bootstrap credential {}", path.display()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => warn!("could not remove bootstrap credential {}: {error}", path.display()),
        }
    }

    #[cfg(test)]
    pub fn for_test(db: Db) -> Self {
        // Nothing delivers in tests; `notify::send` drops into the closed channel.
        Self::new(db, String::new(), PathBuf::from("themes"), tokio::sync::mpsc::channel(1).0)
    }

    pub fn public_page(&self) -> bool {
        self.db.get("public_page").as_deref() == Some("on")
    }

    /// Whether a session cookie may be marked Secure. With `--site` this follows
    /// its scheme; without one the hub does not know the address it was reached
    /// on and must rely on the request: a TLS-terminating proxy sets
    /// `X-Forwarded-Proto`, while a hub answering plain HTTP directly has no such
    /// header. Marking the cookie Secure over plain HTTP would cause the browser
    /// to discard the session.
    ///
    /// The header is supplied by the trusted reverse proxy. Provisioning also
    /// checks it along with the request's Host/Origin; the listener must remain
    /// publicly unreachable so callers cannot bypass that proxy.
    pub fn secure_cookies(&self, headers: &HeaderMap) -> bool {
        if !self.site.is_empty() {
            return !self.site.starts_with("http://");
        }
        forwarded_proto(headers) == Some("https")
    }
}

/// The builder every outbound HTTP client starts from: rustls on ring, the only
/// provider its features enable (so `ClientConfig::builder` selects it, as the
/// Agent's connection does), trusting the bundled Mozilla roots rather than the
/// host's store, which a minimal host or container may not have. reqwest is
/// built without a provider or verifier of its own (`rustls-no-provider`), so it
/// takes this configuration whole; HTTP/1.1 is the only protocol it is built with.
pub(crate) fn http_client() -> reqwest::ClientBuilder {
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let mut tls = rustls::ClientConfig::builder().with_root_certificates(roots).with_no_client_auth();
    tls.alpn_protocols = vec![b"http/1.1".to_vec()];
    reqwest::Client::builder().tls_backend_preconfigured(tls)
}

/// Every route the hub serves.
fn router(app: Shared) -> Router {
    Router::new()
        // Agents.
        .route("/api/agent/ws", get(agent_ws::handler))
        .route("/api/agent/register", post(api::agent_register))
        .route("/api/agent/distribution", get(api::agent_distribution))
        .route("/install.sh", get(api::agent_install_script))
        .route("/agent/v{version}/{arch}", get(api::agent_binary))
        .route("/agent/{arch}", get(api::agent_binary_alias))
        .route("/healthz", get(api::healthz))
        // Read paths; the public page reaches these unauthenticated.
        .route("/api/me", get(api::me))
        .route("/api/nodes", get(api::nodes))
        .route("/api/nodes/{id}/metrics", get(api::metrics))
        .route("/api/ws", get(api::live_ws))
        // Sign-in.
        .route("/api/auth/login", post(auth::login))
        .route("/api/auth/logout", post(auth::logout))
        // Panel.
        .route("/api/nodes", post(api::create_node))
        .route("/api/register-window", post(api::open_register).delete(api::close_register))
        .route("/api/nodes/order", put(api::reorder_nodes))
        .route("/api/nodes/{id}", put(api::update_node).delete(api::delete_node))
        .route("/api/nodes/{id}/token", post(api::reset_token))
        .route("/api/nodes/{id}/traffic", put(api::patch_traffic))
        .route("/api/ping-tasks", get(api::ping_tasks).post(api::save_ping_task))
        .route("/api/ping-tasks/{id}", delete(api::delete_ping_task))
        .route("/api/sessions", get(api::sessions))
        .route("/api/sessions/{id}", delete(api::delete_session))
        .route("/api/settings", get(api::settings).put(api::save_settings))
        .route("/api/geolite", get(geo::status).post(geo::update).delete(geo::cancel))
        .route("/api/notify/test", post(notify::test))
        .route("/api/db", get(api::db_stats))
        .route("/api/db/backup", get(api::db_backup))
        .route("/api/db/maintenance", post(api::db_maintenance))
        .route("/api/db/restore/authorize", post(api::db_restore_authorize))
        .fallback(frontend::serve)
        // A report is a few hundred bytes; anything larger is not a report.
        .layer(tower_http::limit::RequestBodyLimitLayer::new(64 * 1024))
        // The chunked restore upload, merged after that layer rather than beneath
        // it. They raise the ceiling on a single request -- one 4 MiB piece --
        // not on the file behind it: a 256 MiB backup arrives as 64 such
        // requests, so no reverse proxy needs to know the database size. The
        // whole-file ceilings live on `total` and are checked before the first
        // byte is sent.
        .merge(
            Router::new()
                .route("/api/db/restore", post(api::db_restore))
                .layer(tower_http::limit::RequestBodyLimitLayer::new(api::MAX_CHUNK))
                .with_state(app.clone()),
        )
        // After the merge, so the restore route is covered as well.
        .layer(axum::middleware::from_fn_with_state(app.clone(), api::reject_cross_origin_writes))
        // Excludes the agent binary and database backups: both are already
        // compressed and both are megabytes, so deflating them would consume the
        // cores argon2 and the DuckDB writer share for no gain.
        .layer(
            tower_http::compression::CompressionLayer::new().compress_when(
                tower_http::compression::predicate::DefaultPredicate::new()
                    .and(tower_http::compression::predicate::NotForContentType::const_new(
                        "application/octet-stream",
                    ))
                    .and(|status: StatusCode, _: Version, _: &HeaderMap, _: &Extensions| {
                        status != StatusCode::SWITCHING_PROTOCOLS
                    }),
            ),
        )
        .with_state(app)
}

/// The scheme the browser used, as reported by a reverse proxy. Chained proxies
/// append to the header, so the browser's own hop is the first value.
fn forwarded_proto(headers: &HeaderMap) -> Option<&str> {
    let chain = headers.get("x-forwarded-proto")?.to_str().ok()?;
    Some(chain.split(',').next()?.trim())
}

/// Distribution refusal shared by every route that needs a validated local
/// Agent artifact. The text deliberately says what an operator has to do.
pub(crate) fn distribution_unavailable() -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        "romi Agent distribution is not configured; install a verified romi release with its Agent artifact",
    )
        .into_response()
}

// ---- startup ----

struct Args {
    listen: SocketAddr,
    database: String,
    site: String,
    db_memory: Option<String>,
    db_threads: Option<i64>,
    db_temp: Option<String>,
    distribution_dir: Option<PathBuf>,
    bootstrap_password_file: Option<PathBuf>,
}

/// Native installs bind loopback unless explicitly configured otherwise.
fn default_listen() -> &'static str {
    "127.0.0.1:28080"
}

/// Default database file name used when `--db` is omitted.
const DEFAULT_DATABASE: &str = "romi.db";

/// Identity printed by `--version` and used to open `--help`. It never opens
/// the database or makes a network request.
fn version_line() -> String {
    format!("romi-hub {}", env!("CARGO_PKG_VERSION"))
}

/// Bytes from a short human form such as `512MB` or `2GiB`. DuckDB validates the
/// spelling again; this only rejects something that is obviously not a size, so a
/// typo fails at startup rather than at the first spill.
fn valid_size(value: &str) -> bool {
    let trimmed = value.trim();
    let digits = trimmed.trim_end_matches(|c: char| c.is_ascii_alphabetic());
    !digits.is_empty()
        && digits.parse::<f64>().is_ok_and(|n| n > 0.0)
        && trimmed.len() > digits.len()
        && matches!(
            trimmed[digits.len()..].to_ascii_uppercase().as_str(),
            "B" | "KB" | "KIB" | "MB" | "MIB" | "GB" | "GIB" | "TB" | "TIB"
        )
}

fn parse_args() -> Result<Args> {
    let mut listen = None;
    let mut database = DEFAULT_DATABASE.to_owned();
    let mut site = String::new();
    let mut db_memory = None;
    let mut db_threads = None;
    let mut db_temp = None;
    let mut distribution_dir = None;
    let mut bootstrap_password_file = None;
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        let mut value = || it.next().unwrap_or_default();
        match arg.as_str() {
            "--listen" => listen = Some(value()),
            "--db" => database = value(),
            "--site" => site = value(),
            "--db-memory" => db_memory = Some(value()),
            "--db-threads" => {
                let text = value();
                let n: i64 = text.parse().with_context(|| format!("--db-threads {text}"))?;
                anyhow::ensure!((1..=64).contains(&n), "--db-threads must be from 1 to 64");
                db_threads = Some(n);
            }
            "--db-temp" => db_temp = Some(value()),
            "--distribution-dir" => distribution_dir = Some(PathBuf::from(value())),
            "--bootstrap-password-file" => bootstrap_password_file = Some(PathBuf::from(value())),
            "--version" => {
                println!("{}", version_line());
                std::process::exit(0);
            }
            "-h" | "--help" => {
                println!(
                    "{}\n\n\
                     Usage: romi-hub [--listen 127.0.0.1:28080] [--db romi.db] [--site https://hub.example.com]\n\n\
                     --version prints the romi version and exits without opening a database.\n\
                     --listen defaults to 127.0.0.1:28080.\n\
                     Only the built-in default theme is supported.\n\
                     --site is only needed behind a reverse proxy, where the address the\n\
                     panel is reached on is not the one agents should use. Left out, the\n\
                     hub answers on whatever ip:port it is asked, and the panel builds\n\
                     install commands from the address in the browser's bar.\n\
                     --db-memory caps DuckDB's own memory use (default 512MB); it is not a\n\
                     ceiling on the process's resident set.\n\
                     --db-threads caps DuckDB's worker threads (default: up to 8).\n\
                     --db-temp is where DuckDB spills; defaults to <db>.tmp.\n\
                     --distribution-dir validates and serves one local romi Agent\n\
                     distribution; both /install.sh and versioned /agent URLs stay\n\
                     disabled when it is omitted.\n\
                     --bootstrap-password-file writes a fresh Hub's generated admin\n\
                     credential there (0600) instead of printing it to stdout.\n",
                    version_line()
                );
                std::process::exit(0);
            }
            other => anyhow::bail!("unknown argument: {other}"),
        }
    }
    if let Some(value) = &db_memory {
        anyhow::ensure!(valid_size(value), "--db-memory {value} is not a size such as 512MB");
    }
    // `--db` last on the command line consumes nothing and leaves this empty,
    // which the storage layer reads as an in-memory database: the hub would come
    // up, serve, and lose every row at the next restart without ever saying so.
    anyhow::ensure!(!database.is_empty(), "--db needs a file path");
    if let Some(value) = &db_temp {
        anyhow::ensure!(!value.is_empty(), "--db-temp needs a directory");
    }
    if let Some(value) = &distribution_dir {
        anyhow::ensure!(!value.as_os_str().is_empty(), "--distribution-dir needs a directory");
    }
    if let Some(value) = &bootstrap_password_file {
        anyhow::ensure!(
            !value.as_os_str().is_empty() && value.parent().is_some(),
            "--bootstrap-password-file needs a file path"
        );
    }
    let site = if site.is_empty() { std::env::var("ROMI_SITE").unwrap_or_default() } else { site };
    let listen: SocketAddr = listen.unwrap_or_else(|| default_listen().to_owned()).parse()?;
    Ok(Args {
        listen,
        database,
        site: site.trim_end_matches('/').to_owned(),
        db_memory,
        db_threads,
        db_temp,
        distribution_dir,
        bootstrap_password_file,
    })
}

/// Bounds glibc's per-thread malloc arenas before Tokio or DuckDB spawns
/// worker threads. Without this, glibc creates up to 8*cores arenas and retains
/// fragmented pages outside DuckDB's `memory_limit`.
fn tune_allocator() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    unsafe {
        // M_ARENA_MAX = -8 in glibc <malloc.h>.
        const M_ARENA_MAX: libc::c_int = -8;
        extern "C" {
            fn mallopt(param: libc::c_int, value: libc::c_int) -> libc::c_int;
        }
        mallopt(M_ARENA_MAX, 2);
    }
}

/// Asks glibc to return unused heap pages to the OS after large operations
/// (prune, compaction, restore). No-op on other allocators and platforms.
pub(crate) fn trim_allocator() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    unsafe {
        extern "C" {
            fn malloc_trim(pad: libc::size_t) -> libc::c_int;
        }
        malloc_trim(0);
    }
}

fn main() -> Result<()> {
    tune_allocator();
    tokio::runtime::Builder::new_multi_thread().enable_all().build()?.block_on(run())
}

async fn run() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("ROMI_LOG")
                .unwrap_or_else(|_| "romi_hub=info,tower_http=warn".into()),
        )
        .init();

    let args = parse_args()?;
    let (notes, inbox) = tokio::sync::mpsc::channel(notify::QUEUE);
    let mut options = db::Options::default();
    if let Some(memory) = args.db_memory.clone() {
        options.memory_limit = memory;
    }
    if let Some(threads) = args.db_threads {
        options.threads = threads;
    }
    if let Some(temp) = args.db_temp.clone() {
        options.temp_directory = temp;
    }
    let mut app = App::new(
        Db::open_with(&args.database, options)?,
        args.site.clone(),
        StdPath::new(&args.database).parent().unwrap_or_else(|| StdPath::new(".")).to_path_buf(),
        notes,
    );
    if let Some(directory) = &args.distribution_dir {
        let distribution = Distribution::load(directory, env!("CARGO_PKG_VERSION"))?;
        info!(
            "serving romi Agent {} for {} from {} bytes of validated in-memory data",
            distribution.version, distribution.target, distribution.size
        );
        app.distribution = Some(distribution);
    }
    app.bootstrap_password_file = args.bootstrap_password_file.clone();

    let app = Arc::new(app);
    let url = advertised_url(&args.site, args.listen);
    first_run(&app, &url)?;
    // Spelled out because it cannot be discovered later: an in-memory database
    // serves normally and keeps nothing, so the first restart is when an
    // operator would otherwise learn what they chose. `docs/storage.md` records
    // this as a test-only mode.
    if args.database == ":memory:" {
        warn!(
            "--db :memory: keeps nothing: every node, credential and history row is discarded when \
             this process exits. Pass a file path for anything but a throwaway run"
        );
    }
    if exposed_over_plain_http(&url) {
        warn!(
            "this hub answers plain HTTP at {url}; sessions and agent tokens travel in the clear. \
             Put it behind a TLS reverse proxy -- the panel builds install commands from the \
             browser's own address, so nothing here has to change -- then --listen 127.0.0.1:PORT \
             so this port is no longer reachable in the clear"
        );
    }
    // The warning above derives from --site, the address the operator
    // advertises. This one derives from the socket actually open, and the two
    // diverge in the deployment that needs it most: `--site https://...` with
    // --listen left at its wildcard default prints nothing while the port answers
    // plain HTTP to anyone who finds it. The provisioning gate in `api` and the
    // X-Forwarded-Proto cookie flag both assume the proxy cannot be bypassed.
    else if !args.listen.ip().is_loopback() {
        warn!(
            "listening on {} in the clear. If a TLS proxy fronts this hub, callers can still reach \
             this port directly and set their own X-Forwarded-Proto -- --listen 127.0.0.1:{} so the \
             proxy is the only way in",
            args.listen,
            args.listen.port()
        );
    }
    // Checked once here, because the answer is static: `provisioning_allowed`
    // measures every request against --site, so a value that is not an https
    // domain permanently refuses adding and installing nodes however the panel is
    // reached. That refusal names the browser's address and the reverse proxy,
    // both of which are correct here, while the debug line naming --site is off
    // at the default log level. A warning rather than a fatal error: the hub
    // still serves everything else, and an operator upgrading into this check
    // should not lose a running hub. The native Hub installer validates --site
    // at entry with the same domain rule.
    if !args.site.is_empty() && api::https_domain(&args.site).is_none() {
        warn!(
            "--site {} is not an https domain entry, so adding and installing nodes will be refused \
             however the panel is reached: it has to be https://, a domain rather than an address, \
             and nothing after the host",
            args.site
        );
    }

    tokio::spawn(housekeeping(app.clone()));
    tokio::spawn(notify::deliver(app.clone(), inbox));
    tokio::spawn(notify::watch(app.clone()));

    let router = router(app.clone());

    let listener = tokio::net::TcpListener::bind(args.listen).await?;
    info!("listening on {} ({url})", listener.local_addr()?);
    axum::serve(listener, router.into_make_service_with_connect_info::<SocketAddr>())
        .with_graceful_shutdown(shutdown())
        .await?;
    // Flush any in-memory `last_seen` timestamps before closing the database,
    // then commit everything already accepted before the process leaves so a
    // restart does not silently drop the last reports. A failure here is
    // reported rather than swallowed: an operator shutting the hub down is
    // entitled to know that a write did not land.
    agent_ws::flush_seen(&app);
    if let Err(e) = app.db.close() {
        warn!("closing the database cleanly failed: {e:#}");
    }
    Ok(())
}

/// Waits for whichever stop signal arrives first. SIGTERM is the significant
/// one: it is how systemd stops a service, and without handling it a deploy
/// terminates the hub outright rather than letting it finish in-flight
/// requests.
async fn shutdown() {
    // SIGTERM can always be registered; a failure here indicates a broken
    // runtime, and falling back to Ctrl-C alone would reinstate the problem
    // described above.
    let mut term = signal(SignalKind::terminate()).expect("listen for SIGTERM");
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = term.recv() => {}
    }
    info!("shutting down");
}

/// The address printed at startup: `--site` when given, otherwise the listen
/// address with any wildcard resolved to a concrete one, since
/// `http://0.0.0.0:28080` cannot be opened in a browser.
fn advertised_url(site: &str, listen: SocketAddr) -> String {
    if !site.is_empty() {
        return site.to_owned();
    }
    let ip =
        if listen.ip().is_unspecified() { outbound_ip().unwrap_or_else(|| listen.ip()) } else { listen.ip() };
    format!("http://{}", SocketAddr::new(ip, listen.port()))
}

/// This host's own address on its outbound route. Asking the kernel to route a
/// datagram it never sends is the cheapest way to select one interface among
/// several, and it answers without any network traffic. Behind NAT it yields the
/// private address, since the hub cannot know its public one. The native Hub
/// installer requires --site instead of guessing it.
fn outbound_ip() -> Option<IpAddr> {
    [("0.0.0.0:0", "1.1.1.1:80"), ("[::]:0", "[2606:4700:4700::1111]:80")].into_iter().find_map(
        |(bind, route_to)| {
            let socket = std::net::UdpSocket::bind(bind).ok()?;
            socket.connect(route_to).ok()?;
            socket.local_addr().ok().map(|addr| addr.ip())
        },
    )
}

/// True when the hub's own address transmits cookies and tokens in the clear.
/// Plain HTTP to loopback is local development; to anything else it means the
/// session cookie is readable by every intermediate hop.
///
/// A hub behind a TLS-terminating proxy or tunnel is excluded by either route:
/// `--site` is then the https:// address even though the listener speaks plain
/// HTTP, and without one the listener is on loopback, unreachable by others.
fn exposed_over_plain_http(site: &str) -> bool {
    let Some(rest) = site.strip_prefix("http://") else {
        return false;
    };
    !host_is_loopback(rest)
}

/// Loopback test over an `authority` such as `example.com:8080` or `[::1]:8080`.
/// IPv6 literals are bracketed, so the port is not split off at the first
/// colon.
fn host_is_loopback(authority: &str) -> bool {
    let authority = authority.split('/').next().unwrap_or("");
    // RFC 3986 places userinfo before the host, so `127.0.0.1:28080@example.com`
    // reads as loopback to any check splitting at the first colon while the
    // browser resolves the name that follows -- and this decides whether the
    // plaintext warning is printed at all. `provisioning_allowed` parses --site
    // with reqwest::Url and strips it there; both must agree.
    let authority = authority.rsplit('@').next().unwrap_or("");
    let host = match authority.strip_prefix('[') {
        Some(v6) => v6.split(']').next().unwrap_or(""),
        None => authority.split(':').next().unwrap_or(""),
    };
    // Parsed rather than prefix-matched: `127.example.com` is a registered name
    // resolving wherever its owner points it, and reading it as loopback would
    // suppress the only warning that the cookie travels in the clear.
    host.is_empty() || host == "localhost" || host.parse::<IpAddr>().is_ok_and(|a| a.is_loopback())
}

/// Creates the first administrator credential. Interactive development still
/// prints it; a native service writes it to a 0600 file instead so it never
/// reaches the journal through stdout.
fn first_run(app: &App, url: &str) -> Result<()> {
    if app.db.get("admin_password_hash").is_some() {
        return Ok(());
    }
    let password = auth::random_token()[..24].to_owned();
    let hash = auth::hash_password(&password)?;
    if let Some(path) = &app.bootstrap_password_file {
        write_bootstrap_credential(path, &password)?;
        if let Err(error) = app.db.set("admin_password_hash", &hash) {
            // Do not leave a credential on disk for a database that does not
            // know it. A crash between file write and database write leaves the
            // file in place; the next start refuses to overwrite it, which is
            // the safe direction for a one-time secret.
            let _ = std::fs::remove_file(path);
            return Err(error);
        }
        info!("bootstrap administrator credential written to {}", path.display());
        println!("romi Hub is ready; the first-run credential is in {}", path.display());
    } else {
        app.db.set("admin_password_hash", &hash)?;
        println!(
            "\n  romi Hub is ready.\n\n  \
             Sign in at {url}/admin\n  \
             Emergency password: {password}\n\n  \
             This is shown once. Change it under Security.\n"
        );
    }
    Ok(())
}

/// Write a one-time secret with `O_EXCL`, mode 0600, and no overwrite. The
/// parent directory must already be writable by the Hub service account.
fn write_bootstrap_credential(path: &StdPath, password: &str) -> Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true).mode(0o600);
    let mut file = options.open(path).with_context(|| {
        format!(
            "cannot create bootstrap credential {} (it may already exist; refusing to overwrite)",
            path.display()
        )
    })?;
    file.write_all(password.as_bytes())
        .with_context(|| format!("cannot write bootstrap credential {}", path.display()))?;
    file.write_all(b"\n").with_context(|| format!("cannot write bootstrap credential {}", path.display()))?;
    file.sync_all().with_context(|| format!("cannot sync bootstrap credential {}", path.display()))?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
        .with_context(|| format!("cannot restrict bootstrap credential {}", path.display()))?;
    Ok(())
}

/// Billing cycles as whole months. `once` has none, so it never rolls over.
fn cycle_months(cycle: &str) -> Option<u32> {
    Some(match cycle {
        "monthly" => 1,
        "quarterly" => 3,
        "semiannual" => 6,
        "yearly" => 12,
        "biennial" => 24,
        "triennial" => 36,
        _ => return None,
    })
}

/// A node still reporting past its expiry date has been renewed, so the date
/// moves forward by whole cycles to the first one on or after `today`.
///
/// Counted from `anchor`, the date an administrator entered, in one step rather
/// than a cycle at a time from the stored date. Adding a month to 01-31 clamps
/// to 02-28, and adding another to that would give 03-28 and stay on the 28th
/// for good; adding two to 01-31 gives 03-31. The stored date must lie on the
/// anchor's schedule -- a whole number of months after it, as a changed cycle
/// leaves it -- or the anchor is set aside and the date anchors itself.
///
/// Returns the new date and the anchor it was counted from.
fn renewed(expires: Date, anchor: Option<Date>, cycle: &str, today: Date) -> Option<(Date, Date)> {
    let step = cycle_months(cycle)?;
    if expires >= today {
        return None;
    }
    let months =
        |from: Date, to: Date| (to.year() - from.year()) * 12 + to.month() as i32 - from.month() as i32;
    let after = |anchor: Date, n: i32| anchor.add_months(u32::try_from(n).ok()?);
    let (anchor, offset) = anchor
        .map(|a| (a, months(a, expires)))
        .filter(|&(a, n)| after(a, n) == Some(expires))
        .unwrap_or((expires, 0));
    // The fewest cycles that reach today's month; one more if that lands
    // earlier in the month than today.
    let behind = months(expires, today);
    let mut cycles = ((behind + step as i32 - 1) / step as i32).max(1);
    let mut next = after(anchor, offset + cycles * step as i32)?;
    if next < today {
        cycles += 1;
        next = after(anchor, offset + cycles * step as i32)?;
    }
    Some((next, anchor))
}

fn renew_online_nodes(app: &App) -> Result<()> {
    // The hub's local timezone, as with the traffic boundaries: an expiry date
    // is one a person entered, and on a UTC+8 hub UTC is still on the previous day
    // until 08:00 while the panel already shows it expired.
    let today = Date::today();
    let online: Vec<i64> = app.agents.read().unwrap_or_else(|e| e.into_inner()).keys().copied().collect();
    let nodes = app.db.nodes()?;
    let anchors = app.db.expiry_anchors()?;
    let mut rolled = Vec::new();
    for node in &nodes {
        if !online.contains(&node.id) {
            continue;
        }
        let Some(stored) = node.expires_at.as_deref() else { continue };
        let Ok(expires) = stored.parse::<Date>() else { continue };
        let anchor = anchors.get(&node.id).and_then(|d| d.parse::<Date>().ok());
        let Some((next, anchor)) = renewed(expires, anchor, &node.billing_cycle, today) else { continue };
        if !app.db.roll_expiry(node.id, stored, &next.to_string(), &anchor.to_string())? {
            continue;
        }
        info!("node {} is still up past {expires}, expiry rolled to {next}", node.name);
        rolled.push((node.name.as_str(), format!("{expires} → {next}")));
    }
    notify::renewed(app, rolled);
    Ok(())
}

/// Runs the database maintenance when the configured period has passed.
fn automatic_maintenance(app: &App, now: i64) -> Result<()> {
    automatic_maintenance_with(app, now, |app| app.db.maintenance(app.db.retention_days()).map(|_| ()))
}

/// The schedule of [`automatic_maintenance`], with the maintenance itself
/// passed in.
///
/// The attempt is recorded before it runs. A maintenance that fails -- or that
/// takes the process down, as a fatal engine error does -- then waits for the
/// next period instead of being retried on the next hourly tick, and in
/// particular on the tick that runs as soon as a restarted Hub starts.
fn automatic_maintenance_with(app: &App, now: i64, run: impl FnOnce(&App) -> Result<()>) -> Result<()> {
    let days = app
        .db
        .get("maintenance_days")
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|d| [7, 30, 90, 180].contains(d))
        .unwrap_or(0);
    if days == 0 {
        return Ok(());
    }
    let Some(last) = app.db.get("maintenance_last").and_then(|v| v.parse::<i64>().ok()) else {
        return app.db.set("maintenance_last", &now.to_string());
    };
    if now.saturating_sub(last) >= days * 86400 {
        app.db.set("maintenance_last", &now.to_string())?;
        if let Err(e) = run(app) {
            warn!("automatic maintenance failed; the next attempt is in {days} days: {e:#}");
        }
    }
    Ok(())
}

async fn housekeeping(app: Shared) {
    // Delay the first tick so startup is not contending with every agent
    // reconnecting at once.
    let delay = std::time::Duration::from_secs(300);
    let period = std::time::Duration::from_secs(3_600);
    let mut ticker = tokio::time::interval_at(tokio::time::Instant::now() + delay, period);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        ticker.tick().await;
        let app = app.clone();
        if let Err(e) = tokio::task::spawn_blocking(move || {
            let keep = app.db.retention_days();
            match app.db.prune(keep) {
                Ok(pruned) if pruned > 0 => {
                    // Fold deleted row groups back into the reusable block pool
                    // instead of waiting for the 16 MiB WAL auto-checkpoint.
                    if let Err(e) = app.db.checkpoint() {
                        warn!("checkpointing after prune failed: {e:#}");
                    }
                    trim_allocator();
                }
                Ok(_) => {}
                Err(e) => warn!("pruning history failed: {e:#}"),
            }
            if let Err(e) = automatic_maintenance(&app, clock::now()) {
                warn!("automatic maintenance failed: {e:#}");
            }
            if let Err(e) = app.db.expire_sessions() {
                warn!("expiring sessions failed: {e:#}");
            }
            api::discard_abandoned_upload(&app);
            if let Err(e) = renew_online_nodes(&app) {
                warn!("rolling expiry dates failed: {e:#}");
            }
            // After the roll-over, so the digest lists dates as they now stand.
            match notify::expiry_digest(&app, clock::local_now()) {
                Ok(Some(note)) => notify::send(&app, note),
                Ok(None) => {}
                Err(e) => warn!("expiry digest failed: {e:#}"),
            }
        })
        .await
        {
            warn!("housekeeping task failed: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::State;
    use axum::http::{StatusCode, Uri};

    fn app(site: &str) -> App {
        App::new(
            Db::open(":memory:").unwrap(),
            site.into(),
            PathBuf::from("themes"),
            tokio::sync::mpsc::channel(1).0,
        )
    }

    #[test]
    fn automatic_maintenance_is_off_by_default_and_runs_only_when_due() {
        let app = app("");
        automatic_maintenance(&app, 1000).unwrap();
        assert!(app.db.get("maintenance_last").is_none());
        app.db.set("maintenance_days", "7").unwrap();
        automatic_maintenance(&app, 1000).unwrap();
        automatic_maintenance(&app, 1000 + 7 * 86400 - 1).unwrap();
        assert_eq!(app.db.get("maintenance_last").as_deref(), Some("1000"));
        automatic_maintenance(&app, 1000 + 7 * 86400).unwrap();
        assert_eq!(app.db.get("maintenance_last").unwrap(), (1000 + 7 * 86400).to_string());
        automatic_maintenance(&app, 999).unwrap();
        assert_eq!(app.db.get("maintenance_last").unwrap(), (1000 + 7 * 86400).to_string());
    }

    /// A failed maintenance still counts as this period's attempt: the next
    /// hourly tick, and the one a restarted Hub runs at once, do not repeat it.
    #[test]
    fn a_failed_automatic_maintenance_waits_for_the_next_period() {
        let app = app("");
        app.db.set("maintenance_days", "7").unwrap();
        app.db.set("maintenance_last", "1000").unwrap();
        let due = 1000 + 7 * 86400;
        let mut runs = 0;
        automatic_maintenance_with(&app, due, |_| {
            runs += 1;
            anyhow::bail!("out of memory")
        })
        .unwrap();
        assert_eq!(runs, 1);
        assert_eq!(app.db.get("maintenance_last").unwrap(), due.to_string(), "the attempt is recorded");
        for later in [due + 1, due + 3_600, due + 7 * 86400 - 1] {
            automatic_maintenance_with(&app, later, |_| -> Result<()> { panic!("retried at {later}") })
                .unwrap();
        }
        automatic_maintenance_with(&app, due + 7 * 86400, |_| {
            runs += 1;
            Ok(())
        })
        .unwrap();
        assert_eq!(runs, 2, "the next period runs it again");
    }

    /// A request as a reverse proxy would forward it, or as it arrives with none
    /// in front.
    fn proto(forwarded: Option<&str>) -> HeaderMap {
        let mut headers = HeaderMap::new();
        if let Some(scheme) = forwarded {
            headers.insert("x-forwarded-proto", scheme.parse().unwrap());
        }
        headers
    }

    /// Whichever wildcard this kernel supports must parse and carry the default
    /// port; a typo here would surface only as a refused bind at startup.
    #[test]
    fn the_default_listener_is_loopback_on_the_default_port() {
        let addr: SocketAddr = default_listen().parse().expect("the default must parse");
        assert!(addr.ip().is_loopback(), "{addr}");
        assert_eq!(addr.port(), 28_080);
    }

    #[test]
    fn an_expired_node_that_is_still_up_rolls_forward_whole_cycles() {
        let d = |s: &str| s.parse::<Date>().unwrap();
        let next = |expires: &str, cycle: &str, today: &str| renewed(d(expires), None, cycle, d(today));
        // One day past a monthly expiry: the next month, clamped to its end.
        assert_eq!(next("2026-01-31", "monthly", "2026-02-01"), Some((d("2026-02-28"), d("2026-01-31"))));
        // Years overdue: one step to the first date on or after today.
        assert_eq!(next("2024-03-10", "yearly", "2026-08-28"), Some((d("2027-03-10"), d("2024-03-10"))));
        assert_eq!(next("2024-03-10", "yearly", "2026-03-10"), Some((d("2026-03-10"), d("2024-03-10"))));
        // Not yet due, and one-off billing: both left unchanged.
        assert_eq!(next("2026-09-01", "monthly", "2026-08-28"), None);
        assert_eq!(next("2026-08-28", "monthly", "2026-08-28"), None, "due today is not yet past");
        assert_eq!(next("2020-01-01", "once", "2026-08-28"), None);
    }

    /// Each renewal starts from what the previous one stored, as the hourly
    /// sweep does, and must land where counting from the anchor would.
    #[test]
    fn renewal_counts_from_the_anchor_so_a_month_end_stays_at_the_month_end() {
        let d = |s: &str| s.parse::<Date>().unwrap();
        let walk = |start: &str, cycle: &str, days: &[&str]| {
            let (mut expires, mut anchor) = (d(start), Some(d(start)));
            days.iter()
                .map(|today| {
                    if let Some((next, from)) = renewed(expires, anchor, cycle, d(today)) {
                        (expires, anchor) = (next, Some(from));
                    }
                    expires.to_string()
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(
            walk("2026-01-31", "monthly", &["2026-02-01", "2026-03-01", "2026-04-01", "2026-05-01"]),
            ["2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31"]
        );
        // A leap-year February holds the 29th; due on the day is not yet past.
        assert_eq!(
            walk("2028-01-29", "monthly", &["2028-01-30", "2028-02-29", "2028-03-01"]),
            ["2028-02-29", "2028-02-29", "2028-03-29"]
        );
        assert_eq!(
            walk("2026-11-30", "quarterly", &["2026-12-01", "2027-03-01", "2027-06-01"]),
            ["2027-02-28", "2027-05-30", "2027-08-30"]
        );
        assert_eq!(
            walk("2024-02-29", "yearly", &["2024-03-01", "2025-03-01", "2027-06-01", "2028-03-01"]),
            ["2025-02-28", "2026-02-28", "2028-02-29", "2029-02-28"]
        );
        // Offline for months: one call across several cycles.
        assert_eq!(walk("2026-01-31", "monthly", &["2026-04-15"]), ["2026-04-30"]);
        assert_eq!(walk("2026-01-31", "quarterly", &["2026-10-31"]), ["2026-10-31"]);
        assert_eq!(walk("2026-01-31", "quarterly", &["2026-11-01"]), ["2027-01-31"]);
    }

    #[test]
    fn an_anchor_the_stored_date_is_not_on_is_set_aside() {
        let d = |s: &str| s.parse::<Date>().unwrap();
        // A changed cycle keeps the anchor: the date is still whole months on.
        assert_eq!(
            renewed(d("2026-02-28"), Some(d("2026-01-31")), "quarterly", d("2026-03-01")),
            Some((d("2026-05-31"), d("2026-01-31")))
        );
        // A date that is not whole months from the anchor, or before it,
        // anchors itself rather than being moved onto the anchor's day.
        assert_eq!(
            renewed(d("2026-02-27"), Some(d("2026-01-31")), "monthly", d("2026-03-01")),
            Some((d("2026-03-27"), d("2026-02-27")))
        );
        assert_eq!(
            renewed(d("2026-02-28"), Some(d("2026-05-31")), "monthly", d("2026-03-01")),
            Some((d("2026-03-28"), d("2026-02-28")))
        );
    }

    #[tokio::test]
    async fn an_unknown_api_path_is_a_404_not_the_single_page_app() {
        let app = Arc::new(app("http://localhost:8080"));
        let spa = |p: &str| frontend::serve(State(app.clone()), HeaderMap::new(), p.parse::<Uri>().unwrap());

        // A route that no longer exists answers 404 rather than the app shell --
        // the withdrawn GitHub sign-in included, so a stale bookmark or an OAuth
        // app still pointing here fails visibly.
        assert_eq!(spa("/api/auth/github").await.status(), StatusCode::NOT_FOUND);
        assert_eq!(spa("/api/auth/github/callback?code=x").await.status(), StatusCode::NOT_FOUND);
        assert_eq!(spa("/api/nope").await.status(), StatusCode::NOT_FOUND);
        assert_eq!(spa("/api").await.status(), StatusCode::NOT_FOUND);

        // Client-side routes still fall through to the app.
        assert_eq!(spa("/admin").await.status(), StatusCode::OK);
        assert_eq!(spa("/").await.status(), StatusCode::OK);
        // A path merely beginning with "api" is not an API path.
        assert_eq!(spa("/apiary").await.status(), StatusCode::OK);
    }

    /// A request through every route and layer the hub serves.
    async fn send(router: &Router, request: axum::http::Request<axum::body::Body>) -> Response {
        use tower::ServiceExt;
        router.clone().oneshot(request).await.unwrap()
    }

    /// A session cookie for `app`, as the browser would return it.
    fn signed_in(app: &App) -> String {
        let token = auth::random_token();
        app.db.create_session(&auth::sha256(&token), clock::now() + 3600).unwrap();
        format!("{}={token}", auth::COOKIE)
    }

    /// A panel request as the trusted proxy forwards it, from `origin` if any.
    /// The peer is that proxy, which the listener reports through `ConnectInfo`;
    /// `oneshot` bypasses the listener, so the request carries it itself.
    fn panel(method: &str, uri: &str, cookie: &str, origin: Option<&str>) -> axum::http::request::Builder {
        let request = axum::http::Request::builder()
            .method(method)
            .uri(uri)
            .header("host", "monitor.example.com")
            .header("x-forwarded-proto", "https")
            .header("cookie", cookie)
            .extension(axum::extract::ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 40000))));
        match origin {
            Some(origin) => request.header("origin", origin),
            None => request,
        }
    }

    /// The session cookie is sent on same-site requests from pages the operator
    /// does not control, so a write is refused when the browser says it came
    /// from another origin, before the handler runs.
    #[tokio::test]
    async fn a_cookie_authenticated_write_from_another_origin_is_refused() {
        let app = Arc::new(app(""));
        let cookie = signed_in(&app);
        let router = router(app.clone());
        let rename = |origin: Option<&str>| {
            panel("PUT", "/api/settings", &cookie, origin)
                .header("content-type", "application/json")
                .body(axum::body::Body::from(r#"{"site_name":"changed"}"#))
                .unwrap()
        };

        for origin in ["https://evil.example.com", "http://monitor.example.com", "null"] {
            assert_eq!(send(&router, rename(Some(origin))).await.status(), StatusCode::FORBIDDEN, "{origin}");
        }
        assert_eq!(app.db.get("site_name"), None, "nothing was written");
        // Sign-in and sign-out are writes too: a forced sign-in would put the
        // operator in an account of the attacker's choosing.
        let login = panel("POST", "/api/auth/login", "", Some("https://evil.example.com"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(r#"{"username":"admin","password":"x"}"#))
            .unwrap();
        assert_eq!(send(&router, login).await.status(), StatusCode::FORBIDDEN);
        let logout = panel("POST", "/api/auth/logout", &cookie, Some("https://evil.example.com"))
            .body(axum::body::Body::empty())
            .unwrap();
        assert_eq!(send(&router, logout).await.status(), StatusCode::FORBIDDEN);
        assert!(auth::authed(
            &app,
            &HeaderMap::from_iter([(axum::http::header::COOKIE, cookie.parse().unwrap())])
        ));

        // Reads are not refused; a cross-origin page cannot read the answer.
        let read = panel("GET", "/api/settings", &cookie, Some("https://evil.example.com"))
            .body(axum::body::Body::empty())
            .unwrap();
        assert_eq!(send(&router, read).await.status(), StatusCode::OK);

        // The panel's own origin, and a request with no Origin at all, go through.
        assert_eq!(send(&router, rename(Some("https://monitor.example.com"))).await.status(), StatusCode::OK);
        assert_eq!(app.db.get("site_name").as_deref(), Some("changed"));
        app.db.set("site_name", "again").unwrap();
        assert_eq!(send(&router, rename(None)).await.status(), StatusCode::OK);
        assert_eq!(app.db.get("site_name").as_deref(), Some("changed"));
    }

    /// The restore route is merged beneath its own body limit; the origin check
    /// must still cover it, and a refused upload must leave the database alone.
    #[tokio::test]
    async fn a_cross_origin_restore_is_refused_and_changes_nothing() {
        let dir = std::env::temp_dir().join(format!("romi-csrf-restore-{}", &auth::random_token()[..16]));
        std::fs::create_dir_all(&dir).unwrap();
        let live = dir.join("live.db").to_string_lossy().into_owned();
        let app = Arc::new(App::new(
            Db::open(&live).unwrap(),
            String::new(),
            PathBuf::from("themes"),
            tokio::sync::mpsc::channel(1).0,
        ));
        app.db.set("admin_password_hash", &auth::hash_password("the-current-password").unwrap()).unwrap();
        let cookie = signed_in(&app);
        let router = router(app.clone());

        // A backup without the node added afterwards: restoring it removes that node.
        let copy = format!("{live}.copy");
        app.db.backup_into(&copy).unwrap();
        let bytes = std::fs::read(&copy).unwrap();
        std::fs::remove_file(&copy).unwrap();
        let node: db::Node = serde_json::from_value(serde_json::json!({"name": "added later"})).unwrap();
        app.db.create_node(&node, "token").unwrap();

        let restore = |origin: Option<&str>, kind: &str| {
            panel("POST", &format!("/api/db/restore?offset=0&total={}", bytes.len()), &cookie, origin)
                .header("content-type", kind)
                .body(axum::body::Body::from(bytes.clone()))
                .unwrap()
        };
        let refused =
            send(&router, restore(Some("https://evil.example.com"), "application/octet-stream")).await;
        assert_eq!(refused.status(), StatusCode::FORBIDDEN);
        // A form cannot send this type, so a cross-site form post that reached
        // the hub without an Origin is refused as well.
        let form = send(&router, restore(None, "application/x-www-form-urlencoded")).await;
        assert_eq!(form.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
        assert_eq!(app.db.nodes().unwrap().len(), 1, "the database is unchanged");
        assert!(!std::path::Path::new(&format!("{live}.upload")).exists(), "and nothing was received");

        // Same origin and the right type, but no ticket: the password was never
        // confirmed, so nothing is received.
        let unconfirmed =
            send(&router, restore(Some("https://monitor.example.com"), "application/octet-stream")).await;
        assert_eq!(unconfirmed.status(), StatusCode::FORBIDDEN);
        assert!(
            !std::path::Path::new(&format!("{live}.upload")).exists(),
            "an unconfirmed chunk writes nothing"
        );

        let confirm =
            panel("POST", "/api/db/restore/authorize", &cookie, Some("https://monitor.example.com"))
                .header("content-type", "application/json")
                .body(axum::body::Body::from(r#"{"current_password":"the-current-password"}"#))
                .unwrap();
        let confirmed = send(&router, confirm).await;
        assert_eq!(confirmed.status(), StatusCode::OK);
        let body = axum::body::to_bytes(confirmed.into_body(), usize::MAX).await.unwrap();
        let ticket = serde_json::from_slice::<serde_json::Value>(&body).unwrap()["ticket"]
            .as_str()
            .unwrap()
            .to_owned();
        let mut ticketed = restore(Some("https://monitor.example.com"), "application/octet-stream");
        ticketed.headers_mut().insert(api::RESTORE_TICKET, ticket.parse().unwrap());
        let done = send(&router, ticketed).await;
        assert_eq!(done.status(), StatusCode::OK);
        assert!(app.db.nodes().unwrap().is_empty(), "the panel's own restore goes through");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A build writes hashed filenames under `assets/`, so a miss there means a
    /// tab left open across a deploy. Answering with index.html would hand a
    /// script tag HTML, failing on MIME type long after the request that caused
    /// it. Both bundles share the same fallback, so both must refuse.
    #[tokio::test]
    async fn a_missing_hashed_asset_is_a_404_not_the_single_page_app() {
        let app = Arc::new(app("http://localhost:8080"));
        let spa = |p: &str| frontend::serve(State(app.clone()), HeaderMap::new(), p.parse::<Uri>().unwrap());

        assert_eq!(spa("/assets/index-STALE.js").await.status(), StatusCode::NOT_FOUND);
        assert_eq!(spa("/admin/assets/index-STALE.js").await.status(), StatusCode::NOT_FOUND);

        // A route merely beginning with those letters is still a route.
        assert_eq!(spa("/assetsomething").await.status(), StatusCode::OK);
        // A deep client route still reloads into the app.
        assert_eq!(spa("/node/7").await.status(), StatusCode::OK);
    }

    /// What determines the Secure flag: `--site` when set, otherwise the proxy in
    /// front -- the default ip:port deployment, where the hub does not know its
    /// own address.
    #[test]
    fn the_cookie_flag_follows_site_when_it_is_set_and_the_proxy_when_it_is_not() {
        // Local development: no Secure flag, or the browser discards the cookie
        // entirely.
        for local in ["http://127.0.0.1:28080", "http://localhost:28080", "http://[::1]:28080"] {
            assert!(!app(local).secure_cookies(&proto(None)), "{local}");
            assert!(!exposed_over_plain_http(local), "{local} is not exposed");
        }
        // A configured --site takes precedence over the request in both
        // directions: operator configuration outranks a client-settable header.
        assert!(app("https://hub.example.com").secure_cookies(&proto(Some("http"))));
        assert!(!app("http://hub.example.com").secure_cookies(&proto(Some("https"))));
        assert!(!exposed_over_plain_http("https://m.example.com"));
        // A registered name is not an address however it begins: reading one as
        // loopback would suppress the plaintext-cookie warning.
        assert!(exposed_over_plain_http("http://127.example.com"));
        assert!(exposed_over_plain_http("http://127.0.0.1.nip.io"));
        // Nor is userinfo an address: the host follows the '@', and reading the
        // part before it as loopback suppresses the same warning.
        assert!(exposed_over_plain_http("http://127.0.0.1:28080@hub.example.com"));
        assert!(!app("http://127.0.0.1:28080@hub.example.com").secure_cookies(&proto(None)));

        // Without --site the proxy's header is the only indication of scheme.
        let bare = app("");
        assert!(!bare.secure_cookies(&proto(None)), "plain HTTP, answered directly");
        assert!(bare.secure_cookies(&proto(Some("https"))));
        // Chained proxies append, so the browser's own hop is the first value.
        assert!(bare.secure_cookies(&proto(Some("https, http"))));
        assert!(!bare.secure_cookies(&proto(Some("http, https"))));
    }

    /// A hub serving in the clear must report it, and a wildcard listener is not
    /// an address anyone can open. Both concern the URL the hub advertises, which
    /// is `--site` only when one is set.
    #[test]
    fn the_advertised_url_resolves_a_wildcard_listener_and_defers_to_site() {
        let listen = |s: &str| s.parse::<SocketAddr>().unwrap();
        assert_eq!(
            advertised_url("https://hub.example.com", listen("127.0.0.1:28080")),
            "https://hub.example.com"
        );
        assert_eq!(advertised_url("", listen("127.0.0.1:9911")), "http://127.0.0.1:9911");
        assert_eq!(advertised_url("", listen("[::1]:9911")), "http://[::1]:9911");
        // Genuinely in the clear: warn, and still no Secure flag, which is what
        // makes the warning worth printing.
        for remote in ["http://203.0.113.10:28080", "http://hub.example.com"] {
            assert!(!app(remote).secure_cookies(&proto(None)), "{remote}");
            assert!(exposed_over_plain_http(remote), "{remote} is exposed");
        }

        let resolved = advertised_url("", listen("0.0.0.0:28080"));
        assert!(resolved.starts_with("http://") && resolved.ends_with(":28080"), "{resolved}");
        // A host with no outbound route keeps the wildcard, there being nothing
        // else to print; anywhere else the wildcard must not appear.
        if outbound_ip().is_some() {
            assert!(!resolved.contains("0.0.0.0"), "{resolved}");
            assert!(exposed_over_plain_http(&resolved), "{resolved} is exposed");
        }
    }

    #[test]
    fn the_public_page_requires_explicit_opt_in() {
        let app = app("http://x");
        assert!(!app.public_page());
        app.db.set("public_page", "off").unwrap();
        assert!(!app.public_page());
        app.db.set("public_page", "on").unwrap();
        assert!(app.public_page());
    }

    #[test]
    fn agent_distribution_requires_a_validated_local_artifact() {
        assert_eq!(distribution_unavailable().status(), StatusCode::SERVICE_UNAVAILABLE);
        let app = app("http://x");
        assert!(app.distribution.is_none(), "developer startup must not enable distribution");
    }

    #[test]
    fn a_service_bootstrap_credential_is_a_private_file_not_stdout() {
        use std::os::unix::fs::PermissionsExt;

        let directory = std::env::temp_dir().join(format!(
            "romi-bootstrap-{}",
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join("bootstrap-password");
        let mut app = App::new(
            Db::open(":memory:").unwrap(),
            "http://x".into(),
            PathBuf::from("themes"),
            tokio::sync::mpsc::channel(1).0,
        );
        app.bootstrap_password_file = Some(path.clone());
        first_run(&app, "http://x").unwrap();
        let secret = std::fs::read_to_string(&path).unwrap();
        assert!(secret.trim().len() >= 24);
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        let hash = app.db.get("admin_password_hash").unwrap();
        // Restart must neither rotate the password nor overwrite the file.
        first_run(&app, "http://x").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), secret);
        assert_eq!(app.db.get("admin_password_hash").unwrap(), hash);

        // A pre-existing file is never overwritten by a new first run.
        let other = App::new(
            Db::open(":memory:").unwrap(),
            "http://x".into(),
            PathBuf::from("themes"),
            tokio::sync::mpsc::channel(1).0,
        );
        let mut other = other;
        other.bootstrap_password_file = Some(path.clone());
        assert!(first_run(&other, "http://x").is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), secret);

        app.discard_bootstrap_credential();
        assert!(!path.exists());
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[test]
    fn a_restart_without_a_bootstrap_file_does_not_recreate_it() {
        let directory = std::env::temp_dir().join(format!(
            "romi-bootstrap-missing-{}",
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join("bootstrap-password");
        let mut app = app("http://x");
        app.db.set("admin_password_hash", "existing-hash").unwrap();
        app.bootstrap_password_file = Some(path.clone());
        first_run(&app, "http://x").unwrap();
        assert!(!path.exists(), "a non-fresh Hub must not create another bootstrap credential");
        assert_eq!(app.db.get("admin_password_hash").as_deref(), Some("existing-hash"));
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[test]
    fn first_run_sets_a_password_once_and_leaves_it_alone_after() {
        let app = app("http://x");
        first_run(&app, "http://x").unwrap();
        let hash = app.db.get("admin_password_hash").unwrap();
        assert!(hash.starts_with("$argon2"));
        first_run(&app, "http://x").unwrap();
        assert_eq!(app.db.get("admin_password_hash").unwrap(), hash, "must not rotate on restart");
    }

    #[test]
    fn version_identifies_romi_hub_and_uses_a_romi_database_name() {
        assert_eq!(version_line(), format!("romi-hub {}", env!("CARGO_PKG_VERSION")));
        assert!(!version_line().contains("monitor"), "the inherited product name must be gone");
        assert_eq!(DEFAULT_DATABASE, "romi.db");
    }

    /// Over random dates, cycles and anchors: a renewal lands on the anchor's
    /// schedule, on the first date of it that is not in the past, and reaches the
    /// same date whether the node was seen once or at a step on the way.
    #[test]
    fn a_renewal_is_the_first_date_of_the_anchors_schedule_that_is_not_past() {
        use rand::{rngs::StdRng, RngExt, SeedableRng};
        let mut rng = StdRng::seed_from_u64(6);
        let cycles = ["monthly", "quarterly", "semiannual", "yearly", "biennial", "triennial"];
        for _ in 0..20_000 {
            let cycle = cycles[rng.random_range(0..cycles.len())];
            let step = cycle_months(cycle).unwrap();
            let anchor = Date::from_days(rng.random_range(10_000..30_000)).unwrap();
            // A stored date on the anchor's schedule, as earlier renewals leave it.
            let expires = anchor.add_months(step * rng.random_range(0..6)).unwrap();
            let today = Date::from_days(expires.days() + rng.random_range(-30..2_000)).unwrap();
            let case = format!("{cycle} from {anchor}, due {expires}, seen {today}");

            assert_eq!(renewed(expires, Some(anchor), "once", today), None, "{case}");
            let rolled = renewed(expires, Some(anchor), cycle, today);
            if expires >= today {
                assert_eq!(rolled, None, "{case}: a date not yet past was moved");
                continue;
            }
            let (next, kept) = rolled.unwrap();
            assert_eq!(kept, anchor, "{case}");
            assert!(next >= today, "{case}: renewed to {next}, already past");
            let months = (next.year() - anchor.year()) * 12 + next.month() as i32 - anchor.month() as i32;
            assert!(months > 0 && months % step as i32 == 0, "{case}: {next} is {months} months on");
            assert_eq!(anchor.add_months(months as u32), Some(next), "{case}: off the anchor's day");
            let before = anchor.add_months(months as u32 - step).unwrap();
            assert!(before < today, "{case}: {before} was already enough");

            let midway = Date::from_days(rng.random_range(expires.days() + 1..=today.days())).unwrap();
            let (first, anchored) = renewed(expires, Some(anchor), cycle, midway).unwrap();
            let stepped = renewed(first, Some(anchored), cycle, today).map_or(first, |(date, _)| date);
            assert_eq!(stepped, next, "{case}: seen on {midway} first");
        }
    }
}
