//! romi-agent: reports one Linux host to a romi hub over WebSocket.

mod collect;

use std::time::Duration;

// Shares the clock `tokio::time::timeout` and `sleep` read, so deadline
// arithmetic cannot drift from the timers enforcing it, and tests can advance
// it. Outside a paused runtime this is the monotonic clock.
use tokio::time::Instant;

use anyhow::{anyhow, bail, Context, Result};
use futures_util::{Sink, SinkExt, StreamExt};
use serde::Deserialize;
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::handshake::client::Request;
use tokio_tungstenite::tungstenite::http::header::USER_AGENT;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};

use collect::{Collector, Ifaces};

struct Args {
    server: String,
    token: String,
    interval: u64,
    ifaces: Ifaces,
    /// Permits plain HTTP to a hub reached at ip:port with no TLS in front.
    /// Off by default: the token would otherwise travel in the clear.
    insecure: bool,
}

/// Identity printed by `--version` and at the top of `--help`; it opens no
/// network connection and reads no local state.
fn version_line() -> String {
    format!("romi-agent {}", env!("CARGO_PKG_VERSION"))
}

fn usage() -> ! {
    eprintln!(
        "{}\n\n\
         Usage: romi-agent --server <url> --token <token> [options]\n\n\
         Options:\n  \
           --server <url>       Hub base URL, e.g. https://hub.example.com\n  \
           --token <token>      Node token from the hub panel\n  \
           --interval <secs>    Report interval (default 5, or ROMI_INTERVAL)\n  \
           --iface <list>       Traffic interfaces, comma separated; full names\n  \
                                select only those interfaces, while -name removes\n  \
                                one from the default set (or ROMI_IFACE).\n  \
           --insecure           Allow plain ws:// to a remote hub; the token\n  \
                                travels in the clear. Only for a hub reached\n  \
                                at ip:port with no TLS in front.\n  \
           --version             Print the romi version and exit without\n  \
                                reading host state or opening a connection.\n",
        version_line()
    );
    std::process::exit(2)
}

fn parse_args() -> Result<Args> {
    let (mut server, mut token, mut interval, mut iface, mut insecure) = (None, None, None, None, false);
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        let mut value = || it.next().unwrap_or_else(|| usage());
        match arg.as_str() {
            "--server" => server = Some(value()),
            "--token" => token = Some(value()),
            "--interval" => interval = Some(value().parse().unwrap_or_else(|_| usage())),
            "--iface" => iface = Some(value()),
            "--insecure" => insecure = true,
            "--version" => {
                println!("{}", version_line());
                std::process::exit(0);
            }
            "-h" | "--help" => usage(),
            other => bail!("unknown argument: {other}"),
        }
    }
    let server = server.or_else(|| std::env::var("ROMI_SERVER").ok()).unwrap_or_else(|| usage());
    let token = token.or_else(|| std::env::var("ROMI_TOKEN").ok()).unwrap_or_else(|| usage());
    // systemd injects the service's one-time configuration as environment
    // variables, so an installed Agent never carries a token or interval in
    // its ExecStart argv.
    let interval = report_interval(interval, std::env::var("ROMI_INTERVAL"))?;
    let iface = iface.or_else(|| std::env::var("ROMI_IFACE").ok()).unwrap_or_default();
    let ifaces = Ifaces::parse(&iface).map_err(anyhow::Error::msg)?;
    Ok(Args { server, token, interval, ifaces, insecure })
}

/// Report interval in seconds when neither `--interval` nor `ROMI_INTERVAL` is
/// given. The installer, the panel's install command and the docs use the same
/// value; scripts/test_installers.py checks that they agree.
const DEFAULT_INTERVAL: u64 = 5;

fn report_interval(cli: Option<u64>, env: std::result::Result<String, std::env::VarError>) -> Result<u64> {
    let value = match cli {
        Some(value) => value,
        None => match env {
            Ok(value) => value.parse::<u64>().context("ROMI_INTERVAL must be an integer")?,
            Err(std::env::VarError::NotPresent) => DEFAULT_INTERVAL,
            Err(error) => return Err(error.into()),
        },
    };
    anyhow::ensure!((3..=60).contains(&value), "report interval must be 3-60 seconds");
    Ok(value)
}

/// `https://host/path` -> `wss://host/path/api/agent/ws`. The token travels in
/// an Authorization header rather than the query string, keeping it out of
/// reverse-proxy access logs.
///
/// `insecure` declares that the hub has no TLS. It permits plain ws:// to a
/// remote hub and suppresses the bare-host upgrade to TLS; without the latter
/// the flag would dial a port that cannot complete a TLS handshake.
fn ws_url(server: &str, insecure: bool) -> Result<String> {
    let base = server.trim_end_matches('/');
    let scheme = if insecure { "ws" } else { "wss" };
    let base = match base.split_once("://") {
        Some(("https", rest)) => format!("wss://{rest}"),
        Some(("http", rest)) => format!("ws://{rest}"),
        Some(("wss" | "ws", _)) => base.to_owned(),
        _ => format!("{scheme}://{base}"),
    };
    // RFC 3986 places userinfo before the host, so `127.0.0.1:28080@evil.example.com`
    // reads as loopback to any check that splits at the first colon while the
    // connection goes to the name following it -- bypassing both the refusal below
    // and `--insecure`. A hub address never needs userinfo, so it is rejected.
    let authority = base.split("://").nth(1).unwrap_or("").split('/').next().unwrap_or("");
    if authority.contains('@') {
        bail!("server URL must not contain '@': the host is whatever follows it, not what precedes it");
    }
    if base.starts_with("ws://") && !insecure && !is_loopback(&base) {
        bail!(
            "refusing plaintext ws:// to a remote hub; the token would travel in the clear. \
             Pass --insecure if that hub really has no TLS"
        );
    }
    Ok(format!("{base}/api/agent/ws"))
}

/// Parses the host rather than prefix-matching it: `127.attacker.example`
/// begins with the loopback net but resolves elsewhere. IPv6 literals are
/// bracketed, so the port is not split off at the first colon. Anything that is
/// not a literal loopback address falls to the plaintext refusal, including
/// `::ffff:127.0.0.1`.
///
/// `ws_url` has already rejected an authority containing `@`, so the first
/// colon here is the port separator.
fn is_loopback(url: &str) -> bool {
    let authority = url.split("://").nth(1).unwrap_or("").split('/').next().unwrap_or("");
    let host = match authority.strip_prefix('[') {
        Some(v6) => v6.split(']').next().unwrap_or(""),
        None => authority.split(':').next().unwrap_or(""),
    };
    host.parse::<std::net::IpAddr>().map_or(host == "localhost", |ip| ip.is_loopback())
}

#[derive(Deserialize)]
struct Rpc {
    method: String,
    #[serde(default)]
    params: serde_json::Value,
}

#[derive(Deserialize, Clone, Debug)]
struct PingTask {
    id: i64,
    target: String,
    interval: u64,
}

fn notify(method: &str, params: serde_json::Value) -> Message {
    Message::Text(
        serde_json::json!({"jsonrpc": "2.0", "method": method, "params": params}).to_string().into(),
    )
}

/// Writes under a deadline drawn from the remaining silence budget.
///
/// Reads and writes share one `select!` loop, so a socket that never drains
/// also stalls the watchdog; the kernel abandons such a socket only after
/// tcp_retries2, roughly fifteen minutes.
///
/// Charging the write against the remaining budget rather than a fresh
/// [`HUB_SILENCE`] bounds a stall at the end of a quiet stretch: two full
/// budgets would exceed the 120s after which the hub drops the node. An
/// exhausted budget fails the write and ends the session, as the watchdog
/// would have.
///
/// A timed-out write leaves a partial frame in the stream; every caller ends
/// the session on the error, discarding it with the socket.
async fn send(
    ws: &mut (impl Sink<Message, Error = WsError> + Unpin),
    m: Message,
    budget: Duration,
) -> Result<()> {
    tokio::time::timeout(budget, ws.send(m))
        .await
        .map_err(|_| anyhow!("write stalled for {}s", budget.as_secs()))?
        .context("write")
}

/// Remaining silence budget, measured from the last sign of life.
///
/// Every write draws from this single window, so no sequence of writes can
/// push the give-up point beyond one [`HUB_SILENCE`] past the last frame.
fn remaining(last_frame: Instant) -> Duration {
    HUB_SILENCE.saturating_sub(last_frame.elapsed())
}

fn main() -> Result<()> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(4)
        .build()?
        .block_on(run())
}

async fn run() -> Result<()> {
    let args = parse_args()?;
    let url = ws_url(&args.server, args.insecure)?;
    collect::init_host_root()?;
    // Reported once at startup. A service sandbox can cover a mount point --
    // ProtectHome=yes mounts a tmpfs over /home, which is why the installed unit
    // uses read-only -- and the totals then omit that filesystem. The unit file
    // owns that decision, but the discrepancy must not go unreported.
    for mount in collect::shadowed_mounts(&collect::mount_table()) {
        eprintln!("{mount} is covered by another mount and is not counted toward disk totals");
    }
    let mut collector = Collector::new(args.ifaces);
    let counted = collector.counted_ifaces();
    eprintln!(
        "counting traffic on: {}",
        if counted.is_empty() { "none".to_owned() } else { counted.join(" ") }
    );
    let mut wait = 0u64;

    loop {
        // Set by `session` once the handshake completes, so a connect that
        // never finished cannot pass its CONNECT_DEADLINE off as a session
        // that ran. `None` means never connected, which keeps the backoff
        // doubling.
        let mut connected = None;
        if let Err(e) = session(&url, &args.token, &mut collector, args.interval, &mut connected).await {
            eprintln!("session ended: {e:#}");
        }
        wait = reconnect_wait(wait, connected.map_or(Duration::ZERO, |t: Instant| t.elapsed()));
        tokio::time::sleep(jittered(wait, random_unit())).await;
    }
}

/// Backoff before the next connection attempt, derived from the previous wait
/// and the duration of the session that just ended -- measured from the
/// handshake, so a peer that swallows a connect for the whole
/// [`CONNECT_DEADLINE`] earns no credit.
///
/// A session that reported for a while proves the hub reachable and the token
/// valid, so the wait resets to one second. Only short-lived sessions keep
/// doubling, which keeps an agent off a hub in a crash loop.
fn reconnect_wait(previous: u64, lasted: Duration) -> u64 {
    if lasted >= Duration::from_secs(30) {
        1
    } else {
        (previous * 2).clamp(1, MAX_WAIT)
    }
}

/// Ceiling of the reconnect backoff, in seconds; jitter never exceeds it.
const MAX_WAIT: u64 = 60;

/// The actual sleep for a backoff of `base` seconds: spread over ±20% by
/// `unit` (in `[0, 1)`) and capped at [`MAX_WAIT`].
///
/// Without it every agent of a restarted hub retries on the same schedule and
/// the whole fleet arrives in the same second, at every step of the backoff.
/// Only the sleep is spread; the doubling in [`reconnect_wait`] keeps working
/// from the unjittered value, so the ceiling and the climb are unchanged.
fn jittered(base: u64, unit: f64) -> Duration {
    let factor = 0.8 + 0.4 * unit.clamp(0.0, 1.0);
    Duration::from_secs_f64((base as f64 * factor).min(MAX_WAIT as f64))
}

/// A value in `[0, 1)` that differs between agents and between calls.
///
/// No cryptographic quality is needed, so no dependency either: std's
/// `RandomState` is seeded per process from the OS and advances on every
/// construction, and the clock and process id are mixed in on top.
fn random_unit() -> f64 {
    use std::hash::{BuildHasher, Hasher};
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    hasher.write_u128(now.as_nanos());
    hasher.write_u32(std::process::id());
    (hasher.finish() >> 11) as f64 / (1u64 << 53) as f64
}

/// Deadline covering every stage of establishing a connection: resolution,
/// TCP, TLS and the HTTP upgrade.
///
/// Only each TCP attempt has a deadline of its own ([`ADDRESS_DEADLINE`]); the
/// TLS exchange and the HTTP upgrade have none, so a peer that accepts and then
/// goes silent would leave the handshake pending indefinitely, and the agent
/// running without reporting or logging.
///
/// Deliberately generous: a healthy connect takes a quarter of a second, the
/// slowest measured sixty. This is not a latency budget but the point past
/// which nothing is expected to arrive.
const CONNECT_DEADLINE: Duration = Duration::from_secs(120);

/// The hub sends one kind of message, a probe list a few hundred bytes long.
/// Tungstenite's 64 MiB default would hand the peer this process's entire
/// memory budget.
const MAX_MESSAGE: usize = 64 * 1024;

/// How long the agent waits for any frame from the hub before giving up.
///
/// The hub pings every 30 seconds and drops an agent silent for 120. Without a
/// matching watchdog, a one-way path failure -- an expired NAT entry, a route
/// gone dark -- leaves the agent writing into a socket the kernel retransmits
/// on for fifteen minutes, long after the panel has marked the node offline.
///
/// Staying under the hub's own timeout makes the agent give up first, bounding
/// recovery at this constant rather than at tcp_retries2.
const HUB_SILENCE: Duration = Duration::from_secs(90);

/// Budget for one TCP connect to the hub.
///
/// Without it a single address that silently drops SYNs holds the dial for
/// the kernel's full retry schedule (about 127s on Linux), longer than
/// [`CONNECT_DEADLINE`], so a host with a dead IPv6 route would never reach the
/// IPv4 address behind it. Ten seconds covers several SYN retransmits.
const ADDRESS_DEADLINE: Duration = Duration::from_secs(10);

/// `lookup_host` has no deadline of its own; glibc against a black-holed
/// nameserver takes tens of seconds.
const RESOLVE_DEADLINE: Duration = Duration::from_secs(30);

/// Host and port to dial for a ws:// or wss:// URI, with IPv6 brackets removed
/// so the literal resolves.
fn hub_host_port(uri: &tokio_tungstenite::tungstenite::http::Uri) -> Result<(String, u16)> {
    let host = uri.host().context("server URL has no host")?;
    let host = host.strip_prefix('[').and_then(|h| h.strip_suffix(']')).unwrap_or(host);
    let port = match (uri.port_u16(), uri.scheme_str()) {
        (Some(port), _) => port,
        (None, Some("wss")) => 443,
        (None, Some("ws")) => 80,
        (None, scheme) => bail!("unsupported scheme {scheme:?}"),
    };
    Ok((host.to_owned(), port))
}

/// Alternates address families, starting with whichever the resolver put
/// first (RFC 8305 section 4), so one unusable family costs at most one
/// [`ADDRESS_DEADLINE`] before the other is tried.
fn interleave_families(addresses: Vec<std::net::SocketAddr>) -> Vec<std::net::SocketAddr> {
    let Some(first_v6) = addresses.first().map(|a| a.is_ipv6()) else { return addresses };
    let total = addresses.len();
    let (first, second): (Vec<_>, Vec<_>) = addresses.into_iter().partition(|a| a.is_ipv6() == first_v6);
    let (mut first, mut second) = (first.into_iter(), second.into_iter());
    let mut out = Vec::with_capacity(total);
    while out.len() < total {
        out.extend(first.next());
        out.extend(second.next());
    }
    out
}

/// Dials each address in turn, giving each `per_address` before moving on.
async fn connect_tcp(addresses: Vec<std::net::SocketAddr>, per_address: Duration) -> Result<TcpStream> {
    let mut last = anyhow!("server name resolved to no address");
    for address in addresses {
        match tokio::time::timeout(per_address, TcpStream::connect(address)).await {
            Ok(Ok(stream)) => return Ok(stream),
            Ok(Err(e)) => last = anyhow::Error::new(e).context(format!("connect {address}")),
            Err(_) => last = anyhow!("connect {address}: no answer in {}s", per_address.as_secs_f32()),
        }
    }
    Err(last)
}

/// `User-Agent` of every handshake: `romi-agent/<version>`.
///
/// A request without one is what a CDN's bot rules challenge, and an agent
/// cannot answer a challenge: the upgrade comes back 403 with a valid token.
const AGENT_USER_AGENT: &str = concat!("romi-agent/", env!("CARGO_PKG_VERSION"));

/// The upgrade request for one connection, ws:// or wss:// alike. Every
/// connection and reconnection is built here, so they all carry the same
/// headers.
fn handshake_request(url: &str, token: &str) -> Result<Request> {
    let mut request = url.into_client_request()?;
    let headers = request.headers_mut();
    headers.insert("authorization", format!("Bearer {token}").parse().context("token is not header-safe")?);
    headers.insert(USER_AGENT, HeaderValue::from_static(AGENT_USER_AGENT));
    Ok(request)
}

/// One connection: handshake, then report until the socket closes.
async fn session(
    url: &str,
    token: &str,
    collector: &mut Collector,
    interval: u64,
    connected: &mut Option<Instant>,
) -> Result<()> {
    let request = handshake_request(url, token)?;
    let config =
        WebSocketConfig::default().max_message_size(Some(MAX_MESSAGE)).max_frame_size(Some(MAX_MESSAGE));
    let connect = async {
        let (host, port) = hub_host_port(request.uri())?;
        let addresses =
            tokio::time::timeout(RESOLVE_DEADLINE, tokio::net::lookup_host((host.as_str(), port)))
                .await
                .with_context(|| format!("resolving {host} took over {}s", RESOLVE_DEADLINE.as_secs()))?
                .with_context(|| format!("resolve {host}"))?;
        let stream = connect_tcp(interleave_families(addresses.collect()), ADDRESS_DEADLINE).await?;
        // The scheme still selects TLS: wss:// goes through rustls with the
        // bundled web PKI roots exactly as `connect_async` did, ws:// stays
        // plain. Only the TCP dial moved here.
        tokio_tungstenite::client_async_tls_with_config(request, stream, Some(config), None)
            .await
            .context("connect")
    };
    let (mut ws, _) = tokio::time::timeout(CONNECT_DEADLINE, connect)
        .await
        .with_context(|| format!("no connection after {}s", CONNECT_DEADLINE.as_secs()))??;
    eprintln!("connected");
    *connected = Some(Instant::now());
    // The clock starts at the handshake and the hello below draws from it like
    // every other write, so no two writes can each claim a full HUB_SILENCE.
    let mut last_frame = Instant::now();

    send(&mut ws, notify("hello", serde_json::to_value(collector.facts())?), remaining(last_frame)).await?;

    let (result_tx, mut result_rx) = mpsc::channel::<Message>(64);
    let mut ping_tasks: Vec<(PingTask, tokio::task::JoinHandle<()>)> = Vec::new();
    let mut ticker = tokio::time::interval(Duration::from_secs(interval));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    let result = loop {
        tokio::select! {
            _ = ticker.tick() => {
                let m = serde_json::to_value(collector.collect())?;
                if let Err(e) = send(&mut ws, notify("report", m), remaining(last_frame)).await { break Err(e); }
            }
            // Rebuilt each pass from the last frame, so silence costs exactly
            // HUB_SILENCE rather than a polling interval more. Kept separate
            // from the report tick, which --interval can stretch to a minute.
            _ = tokio::time::sleep(remaining(last_frame)) => {
                break Err(anyhow!("no frame from the hub in {}s", HUB_SILENCE.as_secs()));
            }
            Some(msg) = result_rx.recv() => {
                if let Err(e) = send(&mut ws, msg, remaining(last_frame)).await { break Err(e); }
            }
            incoming = ws.next() => {
                // Any frame proves the path alive, including the hub's
                // heartbeat ping -- the only one on an otherwise idle link.
                last_frame = Instant::now();
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        if let Ok(rpc) = serde_json::from_str::<Rpc>(&text) {
                            if rpc.method == "ping.tasks" {
                                if let Ok(tasks) = serde_json::from_value::<Vec<PingTask>>(rpc.params) {
                                    respawn_ping_tasks(&mut ping_tasks, tasks, &result_tx);
                                }
                            }
                        }
                    }
                    // Ping included: tungstenite queues the pong itself and
                    // sends it on the next read; a manual reply would duplicate it.
                    Some(Ok(_)) => {}
                    Some(Err(e)) => break Err(e.into()),
                    None => break Ok(()),
                }
            }
        }
    };

    for (_, handle) in ping_tasks {
        handle.abort();
    }
    result
}

/// Ceiling on concurrent probe loops.
///
/// A task serialises to about forty bytes, so one [`MAX_MESSAGE`] frame could
/// request some fifteen hundred; at the five-second interval floor that is
/// hundreds of outbound connects per second to hub-chosen addresses, which on
/// a shared VPS reads as a port scan and acts as an amplifier. A compromised
/// or merely buggy hub is within the threat model, so the list is bounded
/// rather than trusted.
const MAX_PING_TASKS: usize = 64;

/// Replaces the running probe loops with the hub's current task list, leaving
/// unchanged tasks in place so their timers survive a push.
fn respawn_ping_tasks(
    running: &mut Vec<(PingTask, tokio::task::JoinHandle<()>)>,
    mut wanted: Vec<PingTask>,
    tx: &mpsc::Sender<Message>,
) {
    if wanted.len() > MAX_PING_TASKS {
        // Silent truncation would leave no record of which probes run.
        eprintln!("hub asked for {} ping tasks, running {MAX_PING_TASKS}", wanted.len());
        wanted.truncate(MAX_PING_TASKS);
    }
    running.retain(|(task, handle)| {
        let keep =
            wanted.iter().any(|w| w.id == task.id && w.target == task.target && w.interval == task.interval);
        if !keep {
            handle.abort();
        }
        keep
    });
    for task in wanted {
        if running.iter().any(|(t, _)| t.id == task.id) {
            continue;
        }
        let (tx, spawned) = (tx.clone(), task.clone());
        let handle = tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(spawned.interval.clamp(5, 3600)));
            // As with the report ticker, missed ticks must not fire back to
            // back: the default burst behaviour would turn one stalled
            // resolution into a rapid series of connects.
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            // Logged once per probe per session: a resolver that overruns does
            // so every round, and the resulting gap would otherwise be
            // unexplained.
            let mut said = false;
            let mut lookup = None;
            loop {
                ticker.tick().await;
                let Some(latency) = tcp_ping(&spawned.target, &mut lookup).await else {
                    if !std::mem::replace(&mut said, true) {
                        eprintln!(
                            "{}: name resolution runs past {}ms, so these rounds report no sample \
                             rather than a loss",
                            spawned.target,
                            HANDSHAKE_DEADLINE.as_millis()
                        );
                    }
                    continue;
                };
                let msg =
                    notify("ping.result", serde_json::json!({"task_id": spawned.id, "latency_ms": latency}));
                if tx.send(msg).await.is_err() {
                    return;
                }
            }
        });
        running.push((task, handle));
    }
}

/// Deadline for one handshake, deliberately under the kernel's first SYN
/// retransmit.
///
/// Linux arms its initial SYN timer at one second. A longer wait turns a
/// dropped SYN into a late success, reporting the retransmit timer plus the
/// round trip as latency.
///
/// Cutting it short guarantees that every reading belongs to a handshake
/// completed on the first SYN, and that a dropped one becomes -1. The cost is
/// that a link whose genuine round trip exceeds this reads as unreachable.
const HANDSHAKE_DEADLINE: Duration = Duration::from_millis(900);

/// How many of a name's addresses one probe attempts.
///
/// Each dead address costs a [`HANDSHAKE_DEADLINE`], and a probe must not
/// outlast the five-second floor on its own interval.
const MAX_PING_ADDRS: usize = 3;

/// Round-trip time of a TCP handshake in milliseconds; -1 when no address
/// answered within [`HANDSHAKE_DEADLINE`], `None` when the name could not be
/// resolved in that time.
///
/// The two failure modes must stay distinct. -1 is the protocol's word for a
/// target that did not answer, and the hub folds every negative reading into a
/// bucket's packet loss, so returning it for a slow resolver would draw loss on
/// a link that dropped nothing. An overrun resolution is a sample not taken,
/// which is not a reading of zero.
///
/// The name is resolved before the clock starts: `TcpStream::connect` on a
/// hostname resolves first and connects second, which would fold resolver
/// latency into every sample. glibc caches nothing, so this happens each round.
///
/// `lookup` is the probe's resolution still running from an earlier round; see
/// [`resolved`].
async fn tcp_ping(target: &str, lookup: &mut Option<Lookup>) -> Option<i32> {
    let name = target.to_owned();
    let found =
        resolved(lookup, || tokio::spawn(async move { Ok(tokio::net::lookup_host(name).await?.collect()) }))
            .await?;
    // A resolution error is an unreachable target, which is what -1 reports.
    // Only the deadline is ambiguous.
    let Ok(addresses) = found else { return Some(-1) };
    Some(handshake(addresses.into_iter()).await)
}

/// A name resolution running on its own task, so it outlives the round that
/// started it.
type Lookup = tokio::task::JoinHandle<std::io::Result<Vec<std::net::SocketAddr>>>;

/// The addresses of a probe's target, or `None` when they are not known within
/// [`HANDSHAKE_DEADLINE`]: a resolution slower than a connect is useless as a
/// latency sample, and `lookup_host` has no deadline of its own -- glibc
/// against a black-holed nameserver takes tens of seconds.
///
/// The deadline cannot cancel `getaddrinfo`, which runs to completion on one of
/// the four blocking threads. So an overrunning resolution is kept in `pending`
/// and the next round waits on the same one instead of starting another: a
/// probe has at most one in flight. Starting one every round queued them
/// faster than a dead resolver returns them, without bound, and the agent's own
/// reconnect to the hub resolved behind that queue.
async fn resolved(
    pending: &mut Option<Lookup>,
    start: impl FnOnce() -> Lookup,
) -> Option<std::io::Result<Vec<std::net::SocketAddr>>> {
    let mut lookup = pending.take().unwrap_or_else(start);
    match tokio::time::timeout(HANDSHAKE_DEADLINE, &mut lookup).await {
        Ok(joined) => Some(joined.unwrap_or_else(|e| Err(std::io::Error::other(e)))),
        Err(_) => {
            *pending = Some(lookup);
            None
        }
    }
}

/// Round-trip time of the first address that completes a handshake.
///
/// The clock restarts on each address, so a dead one contributes nothing;
/// summing them would report the accumulated wait as latency.
///
/// Every failure advances to the next address, refusals included. glibc
/// returns the v6 address first, and on a host whose v6 has no route stopping
/// there would permanently report a target reachable over v4 as down.
async fn handshake(addresses: impl Iterator<Item = std::net::SocketAddr>) -> i32 {
    for address in addresses.take(MAX_PING_ADDRS) {
        let started = std::time::Instant::now();
        if let Ok(Ok(_)) = tokio::time::timeout(HANDSHAKE_DEADLINE, TcpStream::connect(address)).await {
            return started.elapsed().as_millis().min(i32::MAX as u128) as i32;
        }
    }
    -1
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_hub_restart_costs_a_second_while_an_unreachable_one_still_backs_off() {
        // Nothing on the other end: double to the ceiling and hold. Zero is
        // what the caller passes for a connect that never completed, so a
        // stalled attempt cannot be credited as a session that ran.
        let mut wait = 0;
        let climb: Vec<u64> = (0..8)
            .map(|_| {
                wait = reconnect_wait(wait, Duration::ZERO);
                wait
            })
            .collect();
        assert_eq!(climb, [1, 2, 4, 8, 16, 32, 60, 60]);

        // A session that ran resets the wait however high it had climbed:
        // the hub-restart case.
        assert_eq!(reconnect_wait(60, Duration::from_secs(3600)), 1);
        // Connected but dropped too early to prove anything: still a retreat.
        assert_eq!(reconnect_wait(4, Duration::from_secs(29)), 8);
    }

    /// The sleep spreads ±20% around each backoff step so agents of a
    /// restarted hub do not reconnect in lockstep, yet never passes the 60s
    /// ceiling.
    #[test]
    fn reconnect_sleeps_are_jittered_within_bounds() {
        let secs = |base, unit| jittered(base, unit).as_secs_f64();
        for base in [1u64, 2, 4, 8, 16, 32, 60] {
            for unit in [0.0, 0.25, 0.5, 0.75, 0.999_999] {
                let s = secs(base, unit);
                assert!(s >= base as f64 * 0.8 - 1e-9, "{base}s at {unit}: {s}");
                assert!(s <= (base as f64 * 1.2).min(60.0) + 1e-9, "{base}s at {unit}: {s}");
            }
        }
        assert!((secs(1, 0.0) - 0.8).abs() < 1e-9);
        assert!((secs(10, 0.999_999) - 12.0).abs() < 1e-3);
        assert_eq!(jittered(60, 0.999_999), Duration::from_secs(60));
        assert!(secs(32, 0.0) < secs(32, 0.5) && secs(32, 0.5) < secs(32, 0.999_999));

        let draws: Vec<f64> = (0..64).map(|_| random_unit()).collect();
        assert!(draws.iter().all(|u| (0.0..1.0).contains(u)), "{draws:?}");
        // Distinct draws: a constant source would put every agent back in step.
        assert!(draws.windows(2).any(|w| w[0].to_bits() != w[1].to_bits()), "{draws:?}");
    }

    #[test]
    fn address_families_alternate_from_the_resolvers_first_choice() {
        let a = |s: &str| s.parse::<std::net::SocketAddr>().unwrap();
        let (v6a, v6b, v6c) = (a("[2001:db8::1]:443"), a("[2001:db8::2]:443"), a("[2001:db8::3]:443"));
        let (v4a, v4b) = (a("192.0.2.1:443"), a("192.0.2.2:443"));
        assert_eq!(interleave_families(vec![v6a, v6b, v6c, v4a, v4b]), [v6a, v4a, v6b, v4b, v6c]);
        assert_eq!(interleave_families(vec![v4a, v6a, v4b]), [v4a, v6a, v4b]);
        assert_eq!(interleave_families(vec![v4a, v4b]), [v4a, v4b]);
        assert!(interleave_families(Vec::new()).is_empty());
    }

    #[test]
    fn hub_host_port_defaults_by_scheme_and_unbrackets_ipv6() {
        let hp = |s: &str| hub_host_port(&s.parse().unwrap()).unwrap();
        assert_eq!(hp("wss://hub.example.com/api/agent/ws"), ("hub.example.com".to_owned(), 443));
        assert_eq!(hp("ws://127.0.0.1/api/agent/ws"), ("127.0.0.1".to_owned(), 80));
        assert_eq!(hp("ws://[::1]:28080/api/agent/ws"), ("::1".to_owned(), 28080));
    }

    /// A dead first address must not use up the whole connect: several
    /// addresses fit inside [`CONNECT_DEADLINE`].
    #[test]
    fn one_dead_address_leaves_room_for_the_next() {
        assert!(ADDRESS_DEADLINE * 4 <= CONNECT_DEADLINE);
        assert!(
            ADDRESS_DEADLINE < Duration::from_secs(127),
            "must stay under the kernel's SYN retry schedule"
        );
    }

    #[tokio::test]
    async fn connect_falls_back_past_an_address_that_never_answers() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let live = listener.local_addr().unwrap();
        // TEST-NET-1 is never assigned: it either drops the SYN, which the
        // per-address deadline cuts short, or fails at once for lack of a route.
        // Both must lead on to the live address.
        let dead: std::net::SocketAddr = "192.0.2.1:9".parse().unwrap();
        let per_address = Duration::from_millis(300);
        let started = std::time::Instant::now();
        connect_tcp(vec![dead, live], per_address).await.expect("falls back to the reachable address");
        assert!(started.elapsed() < per_address * 3, "took {:?}", started.elapsed());
        assert!(connect_tcp(Vec::new(), per_address).await.is_err());
    }

    /// What a hub, or a CDN in front of one, reads off the wire: the versioned
    /// `User-Agent` beside the bearer token and the upgrade headers. The peer
    /// here completes the upgrade, which it refuses when one of those is
    /// missing or malformed.
    #[tokio::test]
    // tungstenite's `Callback` fixes the closure's error type.
    #[allow(clippy::result_large_err)]
    async fn the_handshake_names_the_agent_and_its_version() {
        use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hub = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut received = None;
            let keep = |request: &Request, response: Response| -> Result<Response, ErrorResponse> {
                received = Some(request.headers().clone());
                Ok(response)
            };
            tokio_tungstenite::accept_hdr_async(stream, keep).await.expect("a valid upgrade request");
            received.expect("the upgrade was read")
        });

        let request = handshake_request(&format!("ws://{addr}/api/agent/ws"), "node-token").unwrap();
        let stream = TcpStream::connect(addr).await.unwrap();
        tokio_tungstenite::client_async_tls_with_config(request, stream, None, None)
            .await
            .expect("the hub answers 101");
        let headers = hub.await.unwrap();

        let expected = format!("romi-agent/{}", env!("CARGO_PKG_VERSION"));
        let version = expected.strip_prefix("romi-agent/").unwrap();
        assert!(version.starts_with(|c: char| c.is_ascii_digit()), "{expected}");
        let all = |name: &str| headers.get_all(name).iter().map(|v| v.to_str().unwrap()).collect::<Vec<_>>();
        assert_eq!(all("user-agent"), [expected.as_str()]);
        assert_eq!(all("authorization"), ["Bearer node-token"]);
        assert_eq!(all("host"), [addr.to_string().as_str()]);
        assert!(all("upgrade")[0].eq_ignore_ascii_case("websocket"));
        assert!(all("connection")[0].eq_ignore_ascii_case("upgrade"));
        assert_eq!(all("sec-websocket-version"), ["13"]);
        assert_eq!(all("sec-websocket-key").len(), 1);

        // wss:// is built by the same function: TLS wraps the stream and
        // leaves the request alone.
        let tls = handshake_request("wss://hub.example.com/api/agent/ws", "node-token").unwrap();
        assert_eq!(tls.headers()["user-agent"], expected.as_str());
        assert_eq!(tls.headers()["authorization"], "Bearer node-token");
        assert!(handshake_request("wss://hub.example.com/api/agent/ws", "bad\ntoken").is_err());
    }

    #[test]
    fn ws_url_upgrades_scheme_and_refuses_plaintext_to_remote() {
        assert_eq!(ws_url("https://hub.example.com/", false).unwrap(), "wss://hub.example.com/api/agent/ws");
        assert_eq!(ws_url("http://127.0.0.1:28080", false).unwrap(), "ws://127.0.0.1:28080/api/agent/ws");
        // A bare host defaults to TLS rather than leaking the token.
        assert!(ws_url("hub.example.com", false).unwrap().starts_with("wss://"));
        assert!(ws_url("http://hub.example.com", false).is_err());
        // Bracketed IPv6 loopback is not remote.
        assert_eq!(ws_url("http://[::1]:28080", false).unwrap(), "ws://[::1]:28080/api/agent/ws");
        assert_eq!(ws_url("http://localhost:28080", false).unwrap(), "ws://localhost:28080/api/agent/ws");
        // A name that merely begins like the loopback net belongs to someone
        // else: the host is parsed, not prefix-matched.
        assert!(ws_url("http://127.attacker.example/", false).is_err());
        // Fail closed: a mapped literal is not read as loopback either.
        assert!(ws_url("http://[::ffff:127.0.0.1]:28080", false).is_err());
        // Userinfo places a loopback address where the host check looks and
        // another name where the socket goes; http::Uri resolves this authority's
        // host to evil.example.com. --insecure skips the plaintext refusal, so the
        // check cannot live inside it.
        assert!(ws_url("http://127.0.0.1:28080@evil.example.com/", false).is_err());
        assert!(ws_url("http://127.0.0.1:28080@evil.example.com/", true).is_err());
        assert!(ws_url("https://hub.example.com@evil.example.com/", false).is_err());
        // No token anywhere in the URL; it travels in a header.
        assert!(!ws_url("https://hub.example.com", false).unwrap().contains("token"));
    }

    /// `--insecure` covers a hub reached at ip:port with no TLS: it permits the
    /// plaintext hop and suppresses the bare-host TLS upgrade, which would
    /// otherwise dial wss:// at a port that cannot answer.
    #[test]
    fn insecure_allows_plaintext_to_a_remote_hub_and_stops_upgrading_bare_hosts() {
        assert_eq!(
            ws_url("http://203.0.113.10:28080", true).unwrap(),
            "ws://203.0.113.10:28080/api/agent/ws"
        );
        assert_eq!(ws_url("203.0.113.10:28080", true).unwrap(), "ws://203.0.113.10:28080/api/agent/ws");
        // An explicit https:// hub stays on TLS: the flag permits plaintext
        // rather than forcing it.
        assert_eq!(ws_url("https://hub.example.com", true).unwrap(), "wss://hub.example.com/api/agent/ws");
    }

    #[tokio::test]
    async fn tcp_ping_measures_success_and_reports_failure() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { while listener.accept().await.is_ok() {} });
        // A loopback handshake completes within a millisecond, so this reads 0
        // either way; what it pins is the contract that reachable is
        // non-negative and unreachable is -1.
        let mut lookup = None;
        assert!(tcp_ping(&addr.to_string(), &mut lookup).await.unwrap() >= 0);
        assert_eq!(tcp_ping("127.0.0.1:1", &mut lookup).await, Some(-1), "nothing is listening there");
        // A failed resolution is an unreachable target, not a missing sample.
        // std rejects this port before the resolver is reached, so the
        // assertion needs no network.
        assert_eq!(
            tcp_ping("127.0.0.1:99999", &mut lookup).await,
            Some(-1),
            "an unresolvable target is unreachable"
        );
        assert!(lookup.is_none(), "a resolution that answered is not kept");

        // First address dead: a dual-stack target on a host whose v6 goes
        // nowhere. The probe advances rather than reporting it unreachable.
        let dead: std::net::SocketAddr = "127.0.0.1:1".parse().unwrap();
        assert!(handshake([dead, addr].into_iter()).await >= 0, "a dead address must not end the probe");
        assert_eq!(handshake([dead, dead].into_iter()).await, -1, "every address failed");
        // Past the ceiling the remainder are skipped; a long address list
        // would otherwise hold a probe past its own interval.
        assert_eq!(
            handshake([dead, dead, dead, addr].into_iter()).await,
            -1,
            "a fourth address is not tried"
        );
    }

    /// A resolver that does not answer costs a probe its samples and nothing
    /// more: every round waits on the one resolution already running instead of
    /// starting another, and the answer is used in whichever round it arrives.
    #[tokio::test(start_paused = true)]
    async fn a_probe_never_has_two_resolutions_in_flight() {
        let (answer, wait) = tokio::sync::oneshot::channel::<Vec<std::net::SocketAddr>>();
        let mut wait = Some(wait);
        let mut pending = None;
        let mut started = 0;
        for _ in 0..5 {
            let found = resolved(&mut pending, || {
                started += 1;
                let wait = wait.take().expect("a second resolution was started");
                tokio::spawn(async move { Ok(wait.await.unwrap()) })
            })
            .await;
            assert!(found.is_none(), "an overrun resolution is a sample not taken");
            assert!(pending.is_some());
        }
        assert_eq!(started, 1);

        let address: std::net::SocketAddr = "192.0.2.1:443".parse().unwrap();
        answer.send(vec![address]).unwrap();
        let found = resolved(&mut pending, || unreachable!("the one in flight is the one to wait on")).await;
        assert_eq!(found.unwrap().unwrap(), [address]);
        assert!(pending.is_none(), "the next round resolves afresh");
    }

    /// The deadline must stay under the kernel's first SYN retransmit, or a
    /// dropped SYN returns as roughly 1200ms of apparent latency -- the 1s timer
    /// plus the round trip. Such readings cluster at 1200ms and 3200ms, the
    /// signature of a retransmit rather than a slow link.
    #[test]
    fn the_handshake_deadline_stays_under_the_kernels_syn_timer() {
        assert!(
            HANDSHAKE_DEADLINE < Duration::from_secs(1),
            "a deadline at or past the 1s initial RTO lets retransmits be reported as latency"
        );
    }

    /// The hub pings every 30s and drops an agent silent for 120s. Both ends of
    /// this window are load-bearing and neither is visible from this file.
    ///
    /// The bound holds only because the watchdog sleeps to a deadline and each
    /// write draws from what remains of that same deadline; the two structures
    /// enforcing that are asserted separately below.
    #[test]
    fn the_agent_gives_up_on_a_silent_hub_before_the_hub_gives_up_on_it() {
        assert!(
            HUB_SILENCE < Duration::from_secs(120),
            "past the hub's own timeout the agent stops being what recovers the connection"
        );
        assert!(HUB_SILENCE > Duration::from_secs(60), "two lost heartbeats are a blip, not a dead link");
    }

    /// A sink that never accepts: the socket whose peer has stopped reading,
    /// which is the case the write deadline exists for.
    struct NeverDrains;

    impl Sink<Message> for NeverDrains {
        type Error = WsError;

        fn poll_ready(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), WsError>> {
            std::task::Poll::Pending
        }

        fn start_send(self: std::pin::Pin<&mut Self>, _: Message) -> Result<(), WsError> {
            unreachable!("never ready")
        }

        fn poll_flush(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), WsError>> {
            std::task::Poll::Pending
        }

        fn poll_close(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), WsError>> {
            std::task::Poll::Pending
        }
    }

    /// Every write draws from one clock started at the handshake, so a session
    /// gives up exactly HUB_SILENCE after its last sign of life regardless of
    /// how many writes stalled in between. The hello is the first such write.
    #[tokio::test(start_paused = true)]
    async fn a_slow_hello_cannot_push_the_give_up_point_past_the_hubs_own_timeout() {
        let handshake = Instant::now();
        assert_eq!(remaining(handshake), HUB_SILENCE, "the first write gets the whole budget");

        // A stalled hello must fail at the budget it was handed, not one of
        // its own.
        assert!(send(&mut NeverDrains, notify("hello", serde_json::json!({})), remaining(handshake))
            .await
            .is_err());
        assert_eq!(handshake.elapsed(), HUB_SILENCE, "the stall costs the budget, no more");

        // Afterwards the give-up moment stays at last_frame + HUB_SILENCE:
        // spent plus remaining is always that one window.
        for spent in [0, 30, 89, 90, 200] {
            let last_frame = Instant::now();
            tokio::time::advance(Duration::from_secs(spent)).await;
            assert_eq!(
                last_frame.elapsed() + remaining(last_frame),
                HUB_SILENCE.max(last_frame.elapsed()),
                "{spent}s in, the budget must not push the deadline out"
            );
        }
    }

    #[test]
    fn ping_tasks_keep_their_timers_unless_the_task_changed() {
        // The runtime flavour the binary uses.
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let _g = rt.enter();
        let (tx, _rx) = mpsc::channel(8);
        let mut running = Vec::new();
        let task = |id, target: &str, interval| PingTask { id, target: target.into(), interval };

        respawn_ping_tasks(&mut running, vec![task(1, "a:1", 60), task(2, "b:2", 60)], &tx);
        assert_eq!(running.len(), 2);
        let (first, second) = (running[0].1.id(), running[1].1.id());

        // Task 1 unchanged, task 2 retargeted, task 3 added.
        respawn_ping_tasks(
            &mut running,
            vec![task(1, "a:1", 60), task(2, "c:3", 60), task(3, "d:4", 60)],
            &tx,
        );
        assert_eq!(running.len(), 3);
        assert_eq!(running[0].1.id(), first, "unchanged task must not be restarted");
        // A task whose target changed must be torn down, or it keeps probing
        // the old address.
        assert_ne!(running[1].1.id(), second, "a retargeted task must be restarted");

        // Interval 0 must not take the probe down: tokio's interval panics on
        // a zero period, and a panicked task stops reporting silently.
        respawn_ping_tasks(&mut running, vec![task(9, "e:5", 0)], &tx);
        rt.block_on(async { tokio::time::sleep(Duration::from_millis(50)).await });
        assert!(!running[0].1.is_finished(), "a zero interval must be clamped, not panic the probe");

        // One 64 KiB frame could carry some fifteen hundred of these; the
        // agent enforces its own ceiling rather than trusting the count.
        let flood = (0..500).map(|id| task(id, "f:6", 60)).collect();
        respawn_ping_tasks(&mut running, flood, &tx);
        assert_eq!(running.len(), MAX_PING_TASKS, "the hub does not choose how many probes run");
    }

    #[test]
    fn version_identifies_romi_agent_without_reading_host_state() {
        assert_eq!(version_line(), format!("romi-agent {}", env!("CARGO_PKG_VERSION")));
        assert!(!version_line().contains("monitor"), "the inherited product name must be gone");
    }
}

#[cfg(test)]
mod interval_tests {
    use super::*;
    #[test]
    fn interval_defaults_bounds_and_override_are_explicit() {
        assert_eq!(report_interval(None, Err(std::env::VarError::NotPresent)).unwrap(), 5);
        // An explicitly configured value, including the old default of 3,
        // still wins over the default.
        assert_eq!(report_interval(None, Ok("3".into())).unwrap(), 3);
        assert_eq!(report_interval(Some(3), Err(std::env::VarError::NotPresent)).unwrap(), 3);
        assert_eq!(report_interval(Some(7), Ok("invalid".into())).unwrap(), 7);
        for value in ["-1", "0", "1", "2", "61", "1.5", "1e1", "invalid"] {
            assert!(report_interval(None, Ok(value.into())).is_err());
        }
        for value in ["3", "60"] {
            assert!(report_interval(None, Ok(value.into())).is_ok());
        }
    }
}
