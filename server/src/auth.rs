//! Sessions and the account password, which is the only way to sign in.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::Result;
use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::Argon2;
use axum::extract::{ConnectInfo, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::{clock, App};

pub const COOKIE: &str = "monitor_session";
const SESSION_DAYS: i64 = 14;
/// Failed password attempts allowed per client before it is shut out, and how
/// long the lockout lasts from the failure that reaches the limit.
const MAX_ATTEMPTS: u32 = 5;
const LOCKOUT: Duration = Duration::from_secs(900);

/// How many password checks may run concurrently.
///
/// argon2 is deliberately expensive: one attempt costs 19 MiB and a tenth of a
/// core-second. Unbounded, that cost becomes a lever rather than a defence --
/// the lockout below bounds attempts per address, but nothing bounds the number
/// of addresses, which on IPv6 is a /64 the caller already controls.
///
/// Fixed at one: any limit at or above what the machine can run concurrently is
/// no limit at all. argon2 saturates a core, so a gate of four on a three-core
/// hub never reached four in flight and admitted a flood untouched -- 570 MB
/// against a unit file allowing 256. At one, 633 of 640 attempts are refused.
/// Deriving it from the core count would reopen the hole on smaller machines.
///
/// Refused rather than queued: a queue admits the same flood, merely later. The
/// cost is that two simultaneous sign-ins require one to retry.
pub(crate) const PASSWORD_CHECKS: usize = 1;

pub fn sha256(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

pub fn random_token() -> String {
    hex::encode(rand::random::<[u8; 32]>())
}

pub fn hash_password(password: &str) -> Result<String> {
    let salt =
        SaltString::encode_b64(&rand::random::<[u8; 16]>()).map_err(|e| anyhow::anyhow!("salt: {e}"))?;
    Ok(Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map_err(|e| anyhow::anyhow!("hash password: {e}"))?
        .to_string())
}

/// Whether `password` is the administrator's current one.
///
/// The session alone is not proof of the password: a borrowed or forgotten
/// session would otherwise be enough to take the account over outright. Routes
/// go through `confirm_password`, which adds the sign-in page's limits.
pub fn password_matches(app: &App, password: &str) -> bool {
    app.db.get("admin_password_hash").is_some_and(|stored| verify_password(password, &stored))
}

/// Confirms that `offered` is the administrator's current password, for a
/// route that already holds a session but acts on the credential itself.
///
/// The rules are the sign-in page's: a locked-out client is refused before any
/// work, the check holds the same single permit, a wrong password counts toward
/// the same lockout and a right one clears it. Without the count, a lifted
/// session would be an unthrottled oracle for the password; without the gate,
/// a lever on argon2's cost. The refusal is the status and text to answer with.
pub(crate) fn confirm_password(
    app: &App,
    ip: IpAddr,
    offered: &str,
) -> Result<(), (StatusCode, &'static str)> {
    const BUSY: (StatusCode, &str) = (StatusCode::TOO_MANY_REQUESTS, "too many attempts, try again later");
    if app.throttle.locked(ip) {
        return Err(BUSY);
    }
    // Held across the check below, which is its purpose.
    let Ok(_permit) = app.password_gate.try_acquire() else { return Err(BUSY) };
    if !password_matches(app, offered) {
        app.throttle.record_failure(ip);
        return Err((StatusCode::FORBIDDEN, "current password is incorrect"));
    }
    app.throttle.clear(ip);
    Ok(())
}

fn verify_password(password: &str, stored: &str) -> bool {
    PasswordHash::new(stored)
        .map(|parsed| Argon2::default().verify_password(password.as_bytes(), &parsed).is_ok())
        .unwrap_or(false)
}

/// The unit a client is counted in, for the sign-in lockout and for every other
/// per-client allowance. An IPv6 host is handed a whole /64 and can present each
/// attempt from a fresh address in it, so counting addresses would count
/// nothing. IPv4-mapped addresses are the IPv4 host they name.
pub(crate) fn throttle_key(ip: IpAddr) -> IpAddr {
    match ip.to_canonical() {
        IpAddr::V6(v6) => {
            let s = v6.segments();
            IpAddr::V6(std::net::Ipv6Addr::new(s[0], s[1], s[2], s[3], 0, 0, 0, 0))
        }
        v4 => v4,
    }
}

/// Clients the failure table holds at most. Each entry is a few dozen bytes;
/// the bound exists so a caller rotating through prefixes cannot grow the table
/// for as long as the process lives.
const TRACKED_CLIENTS: usize = 4096;
/// How often expired entries are swept. Sweeping on every failure walked the
/// whole table for each wrong password or registration key.
const SWEEP_EVERY: Duration = Duration::from_secs(60);

/// Per-client failure counter for the password and registration endpoints.
/// Clients are counted by `throttle_key`.
#[derive(Default)]
pub struct Throttle {
    seen: Mutex<Failures>,
}

#[derive(Default)]
struct Failures {
    by_client: HashMap<IpAddr, Strikes>,
    next_sweep: Option<Instant>,
}

#[derive(Clone, Copy)]
struct Strikes {
    count: u32,
    /// The first failure. Failures are counted within LOCKOUT of it.
    since: Instant,
    /// Set by the failure that reaches MAX_ATTEMPTS. The lockout runs a full
    /// LOCKOUT from that moment rather than from `since`: anchored at the first
    /// failure, a fifth attempt made fourteen minutes after the first would
    /// have been locked out for one.
    until: Option<Instant>,
}

impl Strikes {
    fn new(now: Instant) -> Self {
        Self { count: 0, since: now, until: None }
    }

    /// Whether the entry still affects anything at `now`.
    fn live(&self, now: Instant) -> bool {
        match self.until {
            Some(until) => now < until,
            None => now.saturating_duration_since(self.since) < LOCKOUT,
        }
    }
}

impl Failures {
    fn sweep(&mut self, now: Instant) {
        self.by_client.retain(|_, strikes| strikes.live(now));
        self.next_sweep = Some(now + SWEEP_EVERY);
    }
}

impl Throttle {
    pub(crate) fn locked(&self, ip: IpAddr) -> bool {
        self.locked_at(throttle_key(ip), Instant::now())
    }

    pub(crate) fn record_failure(&self, ip: IpAddr) {
        self.record_failure_at(throttle_key(ip), Instant::now());
    }

    pub(crate) fn clear(&self, ip: IpAddr) {
        self.seen.lock().unwrap_or_else(|e| e.into_inner()).by_client.remove(&throttle_key(ip));
    }

    fn locked_at(&self, key: IpAddr, now: Instant) -> bool {
        let mut seen = self.seen.lock().unwrap_or_else(|e| e.into_inner());
        match seen.by_client.get(&key) {
            Some(strikes) if strikes.live(now) => strikes.until.is_some(),
            Some(_) => {
                seen.by_client.remove(&key);
                false
            }
            None => false,
        }
    }

    fn record_failure_at(&self, key: IpAddr, now: Instant) {
        let mut seen = self.seen.lock().unwrap_or_else(|e| e.into_inner());
        if seen.next_sweep.is_none_or(|at| now >= at) {
            seen.sweep(now);
        }
        if !seen.by_client.contains_key(&key) && seen.by_client.len() >= TRACKED_CLIENTS {
            seen.sweep(now);
            // Still full of live entries: give up the one nearest to expiring
            // on its own, preferring a count over a lockout already in force.
            if seen.by_client.len() >= TRACKED_CLIENTS {
                let oldest = seen
                    .by_client
                    .iter()
                    .min_by_key(|(_, strikes)| {
                        (strikes.until.is_some(), strikes.until.unwrap_or(strikes.since))
                    })
                    .map(|(client, _)| *client);
                if let Some(client) = oldest {
                    seen.by_client.remove(&client);
                }
            }
        }
        let strikes = seen.by_client.entry(key).or_insert_with(|| Strikes::new(now));
        // An expired entry the sweep has not reached yet starts over.
        if !strikes.live(now) {
            *strikes = Strikes::new(now);
        }
        strikes.count += 1;
        if strikes.count >= MAX_ATTEMPTS && strikes.until.is_none() {
            strikes.until = Some(now + LOCKOUT);
        }
    }
}

fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(header::COOKIE)?
        .to_str()
        .ok()?
        .split(';')
        .filter_map(|part| part.trim().split_once('='))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| v.to_owned())
}

/// True when the request carries a live session cookie.
pub fn authed(app: &App, headers: &HeaderMap) -> bool {
    cookie_value(headers, COOKIE).is_some_and(|token| app.db.session_valid(&sha256(&token)))
}

fn set_cookie(name: &str, value: &str, max_age: i64, secure: bool) -> String {
    let mut cookie = format!("{name}={value}; HttpOnly; SameSite=Lax; Path=/; Max-Age={max_age}");
    if secure {
        cookie.push_str("; Secure");
    }
    cookie
}

/// Digest of the caller's own session, so a session list can mark it.
pub fn current_session(headers: &HeaderMap) -> Option<String> {
    cookie_value(headers, COOKIE).map(|token| sha256(&token))
}

/// When a session with this expiry was issued. `issue_session` sets the expiry
/// to the issue time plus `SESSION_DAYS`, so this is exact rather than an
/// estimate; the two move together.
pub fn issued_at(expires_at: i64) -> i64 {
    expires_at - SESSION_DAYS * 86_400
}

/// The request's headers decide the Secure flag when the hub has no `--site`;
/// see `App::secure_cookies`.
pub fn issue_session(app: &App, headers: &HeaderMap) -> Result<String> {
    let token = random_token();
    app.db.create_session(&sha256(&token), clock::now() + SESSION_DAYS * 86_400)?;
    Ok(set_cookie(COOKIE, &token, SESSION_DAYS * 86_400, app.secure_cookies(headers)))
}

#[derive(Deserialize)]
pub struct LoginBody {
    #[serde(default)]
    username: String,
    password: String,
}

pub async fn login(
    State(app): State<crate::Shared>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<LoginBody>,
) -> Response {
    let ip = client_ip(&headers, peer.ip());
    if app.throttle.locked(ip) {
        return (StatusCode::TOO_MANY_REQUESTS, "too many attempts, try again later").into_response();
    }
    {
        // Held across the check, which is its purpose, and released before the
        // session is written: that write waits for the writer, which can sit
        // behind a compaction for minutes, and holding the one permit through
        // it answered every other sign-in with "too many attempts".
        let Ok(_permit) = app.password_gate.try_acquire() else {
            return (StatusCode::TOO_MANY_REQUESTS, "too many attempts, try again later").into_response();
        };
        let Some(stored) = app.db.get("admin_password_hash") else {
            return (StatusCode::FORBIDDEN, "password login is disabled").into_response();
        };
        if !verify_password(&body.password, &stored)
            || body.username != app.db.get("admin_username").unwrap_or_else(|| "admin".into())
        {
            app.throttle.record_failure(ip);
            return (StatusCode::UNAUTHORIZED, "invalid account or password").into_response();
        }
    }
    app.throttle.clear(ip);
    // On the blocking pool for the same reason: the wait is not a runtime worker's.
    let (issue_app, issue_headers) = (app.clone(), headers.clone());
    let issued = tokio::task::spawn_blocking(move || issue_session(&issue_app, &issue_headers))
        .await
        .unwrap_or_else(|e| Err(anyhow::anyhow!("数据库任务失败：{e}")));
    match issued {
        Ok(cookie) => {
            crate::notify::signed_in(&app, "账号密码", ip);
            with_cookies(Json(serde_json::json!({"ok": true})), [cookie])
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

pub async fn logout(State(app): State<crate::Shared>, headers: HeaderMap) -> Response {
    if let Some(token) = cookie_value(&headers, COOKIE) {
        // A delete waits for the writer's commit, which may sit behind a
        // compaction; that wait belongs on the blocking pool, not a runtime worker.
        let db = app.db.clone();
        let _ = tokio::task::spawn_blocking(move || db.drop_session(&sha256(&token))).await;
    }
    with_cookies(
        Json(serde_json::json!({"ok": true})),
        [set_cookie(COOKIE, "", 0, app.secure_cookies(&headers))],
    )
}

/// Attaches several `Set-Cookie` headers to one response. An array of header
/// tuples is unsuitable: axum applies those with `HeaderMap::insert`, so a
/// second `Set-Cookie` replaces the first. Empty entries are skipped.
pub fn with_cookies<const N: usize>(response: impl IntoResponse, cookies: [String; N]) -> Response {
    let mut response = response.into_response();
    for cookie in cookies {
        if cookie.is_empty() {
            continue;
        }
        match cookie.parse() {
            Ok(value) => {
                response.headers_mut().append(header::SET_COOKIE, value);
            }
            Err(_) => return (StatusCode::INTERNAL_SERVER_ERROR, "bad cookie").into_response(),
        }
    }
    response
}

/// Peer address, or the last hop in X-Forwarded-For when the request arrived
/// through a loopback reverse proxy. Used for throttling and for the address
/// shown beside a node, never for authorization.
///
/// The header is honoured only when the peer is itself local. Otherwise a
/// caller could mint a fresh identity per request, bypassing the lockout and
/// growing the throttle map without bound.
///
/// The last value is taken, not the first. Both documented proxies append
/// rather than replace -- nginx's `$proxy_add_x_forwarded_for`, caddy's
/// `reverse_proxy` default -- so a caller supplying its own `X-Forwarded-For`
/// leaves that value at the head while the address the proxy observed lands at
/// the tail. Reading the head would return control of the lockout to the
/// caller: rotating the header makes every attempt a fresh address, and writing
/// the operator's address locks them out of the sign-in page.
///
/// A second trusted proxy in front of the local one places its own address at
/// the tail instead. No single value in this header identifies the client, so
/// such a deployment must have its edge write the client address.
///
/// Both addresses are canonicalized: the default dual-stack `[::]` listener
/// reports IPv4 peers, 127.0.0.1 included, as `::ffff:a.b.c.d`, which no IPv6
/// range below recognizes as local.
pub fn client_ip(headers: &HeaderMap, peer: IpAddr) -> IpAddr {
    let peer = peer.to_canonical();
    if !behind_loopback_proxy(peer) {
        return peer;
    }
    // The last field line, not the first: a caller may send several, and a proxy
    // that appends a line of its own leaves the caller's lines ahead of it.
    headers
        .get_all("x-forwarded-for")
        .iter()
        .next_back()
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.rsplit(',').next())
        .and_then(|v| v.trim().parse::<IpAddr>().ok())
        .map_or(peer, |ip| ip.to_canonical())
}

/// Only the local reverse proxy is trusted to supply client forwarding headers.
fn behind_loopback_proxy(ip: IpAddr) -> bool {
    ip.is_loopback()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_password_round_trips_fails_closed_and_never_repeats_a_salt() {
        let hash = hash_password("correct horse battery staple").unwrap();
        assert!(verify_password("correct horse battery staple", &hash));
        assert!(!verify_password("Correct horse battery staple", &hash));
        assert!(!verify_password("", &hash));
        // A corrupt or empty stored hash must fail closed.
        assert!(!verify_password("anything", "not-a-hash"));
        assert!(!verify_password("anything", ""));
        // The salt is per hash, so cracking one row does not reveal every other
        // row sharing that password.
        assert_ne!(hash_password("same").unwrap(), hash_password("same").unwrap());
    }

    /// One client through the full lockout lifecycle: attempts up to the limit
    /// are allowed, the next locks the client out for a full LOCKOUT from the
    /// failure that reached the limit, the lockout expires on its own, and a
    /// success clears a count early. Time is passed in rather than slept.
    #[test]
    fn a_lockout_lands_lasts_its_full_window_and_clears_on_success() {
        let t = Throttle::default();
        let start = Instant::now();
        let ip: IpAddr = "203.0.113.7".parse().unwrap();
        let other: IpAddr = "203.0.113.8".parse().unwrap();
        let held = || t.seen.lock().unwrap().by_client.len();

        // Spread across most of the counting window: the fifth failure lands
        // fourteen minutes after the first.
        for n in 0..MAX_ATTEMPTS {
            let at = start + Duration::from_secs(u64::from(n) * 210);
            assert!(!t.locked_at(ip, at), "attempts up to the limit are still allowed");
            t.record_failure_at(ip, at);
        }
        let fifth = start + Duration::from_secs(840);
        assert!(t.locked_at(ip, fifth), "the attempt past the limit is shut out");
        assert!(!t.locked_at(other, fifth), "the lockout must not spread to other clients");

        // Anchored at the first failure this lockout would have lifted a
        // minute after it landed.
        assert!(t.locked_at(ip, start + LOCKOUT + Duration::from_secs(60)));
        assert!(t.locked_at(ip, fifth + LOCKOUT - Duration::from_secs(1)), "the full window holds");
        // A delay rather than a ban: the client is readmitted on its own, and
        // its entry is gone.
        assert!(!t.locked_at(ip, fifth + LOCKOUT));
        assert_eq!(held(), 0);

        // A count that never reached the limit lapses a window after its first
        // failure, so occasional typos never add up to a lockout.
        for _ in 0..MAX_ATTEMPTS - 1 {
            t.record_failure_at(other, start);
        }
        t.record_failure_at(other, start + LOCKOUT);
        assert!(!t.locked_at(other, start + LOCKOUT));

        // A correct password clears the count, so two typos do not make the next
        // mistake a lockout.
        t.clear(other);
        assert_eq!(held(), 0);
    }

    /// An IPv6 client owns its whole /64, so the lockout is per /64: rotating
    /// addresses inside it gains nothing, and a neighbouring /64 is unaffected.
    #[test]
    fn failures_from_one_ipv6_prefix_lock_the_prefix_and_nothing_else() {
        let t = Throttle::default();
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        for n in 1..=MAX_ATTEMPTS {
            assert!(!t.locked(ip(&format!("2001:db8:0:1::{n:x}"))));
            t.record_failure(ip(&format!("2001:db8:0:1::{n:x}")));
        }
        assert!(t.locked(ip("2001:db8:0:1:ffff::1")), "a fresh address in the same /64 is still locked");
        assert!(!t.locked(ip("2001:db8:0:2::1")), "the next /64 is another client");
        // The IPv4-mapped form is the IPv4 host it names.
        for _ in 0..MAX_ATTEMPTS {
            t.record_failure(ip("::ffff:198.51.100.7"));
        }
        assert!(t.locked(ip("198.51.100.7")));
        assert!(!t.locked(ip("198.51.100.8")), "IPv4 is still counted per address");
        // A success anywhere in the prefix clears it.
        t.clear(ip("2001:db8:0:1::99"));
        assert!(!t.locked(ip("2001:db8:0:1::1")));
    }

    /// The table is bounded however many clients present a failure, and expired
    /// entries are swept on a schedule rather than on every failure.
    #[test]
    fn the_failure_table_is_bounded_and_swept_periodically() {
        let t = Throttle::default();
        let start = Instant::now();
        let held = || t.seen.lock().unwrap().by_client.len();
        let client = |n: usize| IpAddr::from(std::net::Ipv4Addr::from(0x0a00_0000 + n as u32));

        t.record_failure_at(client(0), start);
        let lockout = start + Duration::from_secs(120);
        for _ in 0..MAX_ATTEMPTS {
            t.record_failure_at(client(1), lockout);
        }
        for n in 2..TRACKED_CLIENTS + 10 {
            t.record_failure_at(client(n), start + Duration::from_secs(1));
        }
        assert_eq!(held(), TRACKED_CLIENTS, "a full table gives up an entry for each new one");
        assert!(t.locked_at(client(1), lockout), "counts are evicted before a lockout");

        // Expired counts linger until the next sweep, which a later failure
        // triggers once SWEEP_EVERY has passed.
        let later = start + LOCKOUT + Duration::from_secs(10);
        t.record_failure_at(client(TRACKED_CLIENTS + 10), later);
        assert_eq!(held(), 2, "only the lockout and the newest failure are still live");
        assert!(t.locked_at(client(1), later));
    }

    /// The gate must refuse rather than queue: a queue admits the same flood,
    /// and each attempt that lands costs 19 MiB which remains in a thread's
    /// arena for the life of the process.
    /// The one password permit is for the check, not for the session write that
    /// follows it. That write waits for the writer, which a compaction can
    /// hold for minutes; kept through it, the permit answered every other
    /// sign-in with "too many attempts" for as long.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_sign_in_waiting_for_the_writer_does_not_refuse_the_next() {
        let app = std::sync::Arc::new(crate::App::for_test(crate::db::Db::open(":memory:").unwrap()));
        app.db.set("admin_password_hash", &hash_password("correct horse").unwrap()).unwrap();
        let attempt = |app: &crate::Shared, password: &str, from: &str| {
            login(
                State(app.clone()),
                ConnectInfo(from.parse().unwrap()),
                HeaderMap::new(),
                Json(LoginBody { username: "admin".into(), password: password.into() }),
            )
        };

        let (entered, busy) = std::sync::mpsc::channel();
        let (release, held) = std::sync::mpsc::channel();
        let holder = {
            let db = app.db.clone();
            std::thread::spawn(move || db.hold_writer(entered, held))
        };
        busy.recv_timeout(std::time::Duration::from_secs(5)).unwrap();

        // Verified, and now waiting for the writer to store its session.
        let first = tokio::spawn(attempt(&app, "correct horse", "198.51.100.20:40000"));
        let queued = |app: &crate::App| app.db.queue_stats()["queued_ops_current"].as_u64().unwrap();
        while queued(&app) < 2 {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert!(!first.is_finished());

        // Another client is checked on its own merits, and refused for them.
        let second = attempt(&app, "wrong", "198.51.100.21:40000").await;
        assert_eq!(second.status(), StatusCode::UNAUTHORIZED);

        release.send(()).unwrap();
        holder.join().unwrap().unwrap();
        let first = first.await.unwrap();
        assert_eq!(first.status(), StatusCode::OK);
        assert!(first.headers().contains_key(header::SET_COOKIE));
    }

    #[test]
    fn the_password_gate_refuses_a_flood_rather_than_queueing_it() {
        let app = crate::App::for_test(crate::db::Db::open(":memory:").unwrap());
        let other = crate::App::for_test(crate::db::Db::open(":memory:").unwrap());
        let held: Vec<_> =
            (0..PASSWORD_CHECKS).map(|_| app.password_gate.try_acquire().expect("up to the limit")).collect();
        assert!(app.password_gate.try_acquire().is_err(), "the attempt past the limit must be refused");
        assert!(
            other.password_gate.try_acquire().is_ok(),
            "an independent Hub instance must not inherit another instance's load"
        );
        drop(held);
        assert!(app.password_gate.try_acquire().is_ok(), "permits come back when the checks finish");
    }

    /// A session cookie's round trip: the flags it is issued with, sharing a
    /// response with a second cookie, and being extracted from the single header
    /// the browser returns them in.
    #[test]
    fn a_session_cookie_goes_out_locked_down_alongside_others_and_parses_back() {
        let session = set_cookie(COOKIE, "abc123", 3_600, true);
        assert!(session.contains("HttpOnly") && session.contains("SameSite=Lax"));
        assert!(session.contains("Secure"));
        assert!(!set_cookie(COOKIE, "abc123", 3_600, false).contains("Secure"));

        // axum applies an array of header tuples with insert(), keeping only the
        // last Set-Cookie; this helper appends instead.
        let response = with_cookies(StatusCode::OK, [session, set_cookie("theme", "dark", 0, true)]);
        let set: Vec<_> = response.headers().get_all(header::SET_COOKIE).iter().collect();
        assert_eq!(set.len(), 2, "both cookies must reach the browser");
        // Empty entries are skipped rather than emitting a blank header.
        let response = with_cookies(StatusCode::OK, ["a=1".to_owned(), String::new()]);
        assert_eq!(response.headers().get_all(header::SET_COOKIE).iter().count(), 1);

        // And back: the browser returns them all in a single header.
        let mut h = HeaderMap::new();
        h.insert(header::COOKIE, "other=1; monitor_session=abc123; x=2".parse().unwrap());
        assert_eq!(cookie_value(&h, COOKIE).as_deref(), Some("abc123"));
        assert_eq!(cookie_value(&h, "missing"), None);
        assert_eq!(cookie_value(&HeaderMap::new(), COOKIE), None);
    }

    #[test]
    fn forwarded_header_is_trusted_only_behind_a_loopback_proxy() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        let xff = |v: &str| {
            let mut h = HeaderMap::new();
            h.insert("x-forwarded-for", v.parse().unwrap());
            h
        };

        // Nothing arrived with the request: the proxy appended the single
        // address it observed, which is the entire header.
        assert_eq!(client_ip(&xff("198.51.100.9"), ip("127.0.0.1")).to_string(), "198.51.100.9");

        // The caller supplied a header of its own. Both documented proxies
        // append, so the fabricated value sits at the head and the proxy's
        // observation at the tail; reading the head would let a caller choose its
        // own throttle bucket each request, or claim the operator's address.
        let forged = xff("10.0.0.2, 198.51.100.9");
        for peer in ["127.0.0.1", "::1"] {
            assert_eq!(client_ip(&forged, ip(peer)).to_string(), "198.51.100.9", "{peer}");
        }

        // The caller sent the header as several field lines. A proxy that adds
        // a line of its own rather than joining them puts its observation in
        // the last line; the first is still the caller's.
        let mut lines = xff("10.0.0.2");
        lines.append("x-forwarded-for", "10.0.0.3, 10.0.0.4".parse().unwrap());
        lines.append("x-forwarded-for", "198.51.100.9".parse().unwrap());
        assert_eq!(client_ip(&lines, ip("127.0.0.1")).to_string(), "198.51.100.9");
        let mut joined = xff("10.0.0.2");
        joined.append("x-forwarded-for", "10.0.0.3, 198.51.100.9".parse().unwrap());
        assert_eq!(client_ip(&joined, ip("::1")).to_string(), "198.51.100.9");
        assert_eq!(client_ip(&joined, ip("203.0.113.5")), ip("203.0.113.5"));

        // A private or link-local peer may be a direct client, so it must not
        // choose its own throttle bucket with a forwarding header.
        for peer in ["10.0.0.1", "169.254.0.1", "fd00::1", "fe80::1"] {
            assert_eq!(client_ip(&forged, ip(peer)), ip(peer), "{peer}");
        }
        assert_eq!(client_ip(&forged, ip("::ffff:172.18.0.4")), ip("172.18.0.4"));
        assert_eq!(client_ip(&HeaderMap::new(), ip("::ffff:203.0.113.5")), ip("203.0.113.5"));

        // Directly from the internet the entire header is caller-supplied, and
        // honouring any part of it bypasses the lockout.
        assert_eq!(client_ip(&forged, ip("203.0.113.5")), ip("203.0.113.5"));
        assert_eq!(client_ip(&forged, ip("2001:db8::5")), ip("2001:db8::5"));
        // No header at all: the peer address is used.
        assert_eq!(client_ip(&HeaderMap::new(), ip("10.0.0.1")), ip("10.0.0.1"));
    }

    /// Over random header lines: a peer that is not the local proxy is its own
    /// address whatever it sends, and behind the proxy only the last field of
    /// the last line counts -- nothing a caller puts ahead of it changes the
    /// answer.
    #[test]
    fn only_the_proxys_own_observation_ever_chooses_the_client_address() {
        use rand::{rngs::StdRng, Rng, SeedableRng};
        let mut rng = StdRng::seed_from_u64(7);
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        let any = |rng: &mut StdRng| -> String {
            match rng.random_range(0..6) {
                0 => format!(
                    "{}.{}.{}.{}",
                    rng.random_range(1..224),
                    rng.random_range(0..256),
                    rng.random_range(0..256),
                    rng.random_range(1..255)
                ),
                1 => format!("2001:db8:{:x}::{:x}", rng.random_range(0..0xffff), rng.random_range(1..0xffff)),
                2 => format!("::ffff:198.51.100.{}", rng.random_range(1..255)),
                3 => "127.0.0.1".into(),
                4 => "unknown".into(),
                _ => String::new(),
            }
        };
        for _ in 0..5_000 {
            let last = any(&mut rng);
            let mut lines: Vec<Vec<String>> = Vec::new();
            for _ in 0..rng.random_range(0..4) {
                let fields = rng.random_range(1..4);
                lines.push((0..fields).map(|_| any(&mut rng)).collect());
            }
            let ahead = rng.random_range(0..3);
            let mut tail: Vec<String> = (0..ahead).map(|_| any(&mut rng)).collect();
            let (left, right) = (rng.random_range(0..3), rng.random_range(0..3));
            tail.push(format!("{}{last}{}", " ".repeat(left), " ".repeat(right)));
            lines.push(tail);
            let mut headers = HeaderMap::new();
            for line in &lines {
                headers.append("x-forwarded-for", line.join(",").parse().unwrap());
            }
            let case = format!("{lines:?}");

            let direct = ip(["203.0.113.5", "10.0.0.1", "2001:db8::5", "fe80::1", "::ffff:172.18.0.4"]
                [rng.random_range(0..5)]);
            assert_eq!(client_ip(&headers, direct), direct.to_canonical(), "{case} from {direct}");

            let proxy = ip(["127.0.0.1", "::1", "::ffff:127.0.0.1", "127.8.8.8"][rng.random_range(0..4)]);
            let expected = last.parse::<IpAddr>().map_or(proxy.to_canonical(), |seen| seen.to_canonical());
            assert_eq!(client_ip(&headers, proxy), expected, "{case} through {proxy}");
        }
    }

    /// Over random failure times: fewer than the limit inside one window never
    /// locks; the limit locks from the failure that reached it for exactly one
    /// window, which further failures do not extend; and other clients failing
    /// in between change none of it.
    #[test]
    fn a_lockout_begins_at_the_limit_and_lasts_one_window_whatever_else_happens() {
        use rand::{rngs::StdRng, Rng, SeedableRng};
        let mut rng = StdRng::seed_from_u64(8);
        let start = Instant::now();
        let window = LOCKOUT.as_secs();
        let client = IpAddr::from([198, 51, 100, 7]);
        for round in 0..300 {
            let t = Throttle::default();
            let mut failures: Vec<u64> =
                (0..rng.random_range(1..12)).map(|_| rng.random_range(0..window)).collect();
            failures.sort_unstable();
            let reached = failures.get(MAX_ATTEMPTS as usize - 1).copied();
            // Failures (1), other clients failing (0) and questions (2), in time
            // order; a question in the very second of a failure is asked after it.
            let mut events: Vec<(u64, u8)> = failures.iter().map(|&at| (at, 1)).collect();
            events.extend((0..40).map(|_| (rng.random_range(0..3 * window), 0)));
            events.extend((0..60).map(|_| (rng.random_range(0..3 * window), 2)));
            if let Some(at) = reached {
                events.extend([(at + window - 1, 2), (at + window, 2)]);
            }
            events.sort_unstable();
            for (at, kind) in events {
                let now = start + Duration::from_secs(at);
                match kind {
                    0 => {
                        let other = IpAddr::from([10, 0, rng.random_range(0..4), rng.random_range(0..8)]);
                        t.record_failure_at(other, now);
                    }
                    1 => t.record_failure_at(client, now),
                    _ => {
                        let locked = reached.is_some_and(|from| at >= from && at < from + window);
                        assert_eq!(
                            t.locked_at(client, now),
                            locked,
                            "round {round}: asked at {at}s after failures at {failures:?}"
                        );
                    }
                }
            }
        }
    }
}
