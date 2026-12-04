//! Data-page routes: statistics, backup, chunked restore and maintenance.

use axum::extract::{ConnectInfo, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::json;

use crate::auth::{client_ip, issue_session, random_token, with_cookies};
use crate::clock;
use crate::{App, Shared};

use super::{bad, fail, invalidate_snapshot, Admin};

// ---- the database itself ----

/// The largest single request the restore upload accepts, and the reason it
/// sits outside the router's 64 KiB body limit. It is twice the 4 MiB the panel
/// sends, so the chunk size remains the panel's concern alone and requires no
/// negotiated handshake.
///
/// **This, not the whole-file ceiling below, is what a reverse proxy must pass.** A
/// backup of any size arrives 4 MiB at a time, so `client_max_body_size` no
/// longer tracks the size of the database.
pub const MAX_CHUNK: usize = 8 * 1024 * 1024;

/// The whole-file ceiling, checked against the declared `total` on
/// the first request rather than by counting bytes as they arrive, so an
/// oversized upload is refused before a byte is sent.
///
/// The backup ceiling is shared with the archive validator (`db::MAX_ARCHIVE`),
/// so the HTTP limit and the storage limit cannot drift apart. Restoring copies
/// the file into a staging database and then replaces the live one; that is
/// bounded work appropriate for a small self-hosted hub.
pub const MAX_RESTORE: u64 = crate::db::MAX_ARCHIVE;

/// One request of an upload: `total` is the whole file, `offset` where this piece
/// belongs within it.
///
/// The state of an upload is the length of the file on disk. A piece continues
/// an upload only if it begins exactly where the last ended, `offset = 0`
/// truncates whatever an interrupted attempt left behind, and nothing is ever
/// left to collect. Who may send a piece is a separate matter, decided by the
/// restore ticket (see `db_restore_authorize`), not by this protocol.
#[derive(Deserialize)]
pub struct Chunk {
    offset: u64,
    total: u64,
}

/// Appends one piece to `path`, returning the file's length afterwards; the
/// caller compares that against `total` to determine completion.
///
/// A piece lands whole or not at all -- a failure truncates back to where it
/// began -- so retrying one always aligns on the same offset.
///
/// ponytail: strictly sequential, one round trip per chunk. Concurrent pieces
/// would require pwrite, a commit step and a hash to prove there are no gaps,
/// and would save about a second on a 6.7 MB backup.
async fn receive(path: &str, chunk: &Chunk, max: u64, body: axum::body::Body) -> Result<u64, anyhow::Error> {
    if chunk.total == 0 || chunk.total > max {
        anyhow::bail!("文件必须在 1 字节到 {} MiB 之间", max / 1024 / 1024);
    }
    if chunk.offset > chunk.total {
        anyhow::bail!("分片位置越过了文件末尾");
    }

    let mut options = std::fs::OpenOptions::new();
    // Only the first piece may create the file, and it truncates: whatever an
    // interrupted upload left behind is overwritten rather than accumulated.
    if chunk.offset == 0 {
        options.write(true).create(true).truncate(true);
    } else {
        options.append(true);
    }
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = match options.open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            anyhow::bail!("这次上传已经不在了，请从头开始")
        }
        Err(e) => return Err(e.into()),
    };

    let already = file.metadata()?.len();
    if already != chunk.offset {
        anyhow::bail!("分片接不上：已经收到 {already} 字节，这一片却从 {} 开始", chunk.offset);
    }

    match append(&mut file, chunk, body).await {
        Ok(received) => Ok(chunk.offset + received),
        Err(e) => {
            // Undo a partially written piece so a retry aligns again.
            let _ = file.set_len(chunk.offset);
            Err(e)
        }
    }
}

/// Streams one request body onto the end of `file`. The byte count is checked
/// here as well as by the route's body limit: these are the only paths on the hub
/// that write a caller's bytes to disk, so they do not depend on a layer that
/// could be reordered away.
async fn append(
    file: &mut std::fs::File,
    chunk: &Chunk,
    body: axum::body::Body,
) -> Result<u64, anyhow::Error> {
    use std::io::Write;
    use std::pin::Pin;

    let mut stream = body.into_data_stream();
    let mut received = 0u64;
    while let Some(piece) =
        std::future::poll_fn(|cx| futures_core::Stream::poll_next(Pin::new(&mut stream), cx)).await
    {
        let piece = piece?;
        received += piece.len() as u64;
        if chunk.offset + received > chunk.total {
            anyhow::bail!("这一片超出了声明的文件大小");
        }
        file.write_all(&piece)?;
    }
    Ok(received)
}

/// A scratch file beside the database, so the copy lands on the same filesystem
/// the database has room on. The random component keeps two concurrent calls
/// apart, since the copy refuses an existing file.
fn scratch_path(app: &App, kind: &str) -> String {
    // Beside the database, so the copy lands on a filesystem that has room for
    // it; inside the temporary directory when the hub is in memory. See
    // `db::scratch_beside`, which is also what the restore's own scratch files
    // use -- two spellings of this rule is how the in-memory case was wrong once
    // already.
    crate::db::scratch_beside(&app.db.file(), kind)
}

/// The data page's figures.
///
/// Off the runtime, like the three routes below: `stats` counts every row of
/// `metric` and `ping_record`, which is a scan of each and grows with
/// `retention_days`. It reads a pooled connection rather than the writer's, so a
/// slow count delays other reads instead of the agents' reports -- but it is
/// still seconds of work on a large history, which is why it is not on a Tokio
/// core worker.
pub async fn db_stats(_: Admin, State(app): State<Shared>) -> Response {
    match tokio::task::spawn_blocking(move || app.db.stats()).await {
        Ok(Ok(stats)) => Json(stats).into_response(),
        Ok(Err(e)) => fail(e),
        Err(e) => fail(anyhow::anyhow!(e)),
    }
}

/// Returns a consistent, data-only archive of the whole database.
///
/// The copy is data-only (one Parquet member per persistent table plus a
/// manifest), written while a reader transaction sees one MVCC snapshot. Normal
/// telemetry keeps committing and no Agent is disconnected; only a file
/// replacement waits behind the read side of the gate. The copy is then unlinked
/// while still open, so it exists only for the duration of this response. The
/// format is documented in `db::backup`.
pub async fn db_backup(_: Admin, State(app): State<Shared>) -> Response {
    let path = scratch_path(&app, "backup");
    // Off the runtime: this reads every table inside one reader transaction and
    // only holds the read side of the replacement gate, so the archive is one
    // consistent snapshot without blocking normal writes.
    //
    // The archive is opened and its name removed in the same blocking task. The
    // task runs to completion even when the client gives up and this handler is
    // dropped, so a cancelled download cannot leave a full credential snapshot
    // on disk; the open handle keeps the unlinked file readable for the stream.
    let opened = tokio::task::spawn_blocking(move || export_backup(&app.db, &path)).await;
    match opened.map_err(|e| anyhow::anyhow!(e)).and_then(|r| r) {
        Ok((file, size)) => (
            [
                (header::CONTENT_TYPE, "application/octet-stream".to_owned()),
                (header::CONTENT_LENGTH, size.to_string()),
                // The entire credential store: no shared cache may retain a copy.
                (header::CACHE_CONTROL, "no-store".to_owned()),
                (
                    header::CONTENT_DISPOSITION,
                    format!("attachment; filename=\"romi-{}.tar.gz\"", clock::local_now().compact()),
                ),
            ],
            axum::body::Body::from_stream(tokio_util::io::ReaderStream::new(tokio::fs::File::from_std(file))),
        )
            .into_response(),
        Err(e) => fail(e),
    }
}

/// Writes the archive to `path`, opens it and removes the name before returning
/// the open handle and its size, whatever the outcome. Blocking.
fn export_backup(db: &crate::db::Db, path: &str) -> anyhow::Result<(std::fs::File, u64)> {
    let archive = db.backup_into(path).and_then(|_| {
        let file = std::fs::File::open(path)?;
        let size = file.metadata()?.len();
        Ok((file, size))
    });
    let _ = std::fs::remove_file(path);
    archive
}

/// Header every restore chunk carries: the ticket `db_restore_authorize` issued.
pub const RESTORE_TICKET: &str = "x-restore-ticket";
/// How long a ticket survives without a chunk arriving. A chunk is at most
/// 4 MiB, so a live upload never comes near it; an abandoned one stops being a
/// standing licence to replace the database.
const RESTORE_TICKET_IDLE: std::time::Duration = std::time::Duration::from_secs(15 * 60);

/// The restore upload the current password was last confirmed for. Only the
/// digest is kept, as for sessions and node tokens.
pub(crate) struct RestoreUpload {
    digest: String,
    touched: std::time::Instant,
}

#[derive(Deserialize)]
pub struct RestoreProof {
    #[serde(default)]
    current_password: String,
}

/// Confirms the current password before a restore and answers with a ticket
/// that every chunk of the upload must carry.
///
/// A restore replaces the account and password with the backup's, so it is a
/// credential change, and a session is no more proof of the password here than
/// it is in `save_settings`: the check is the same `confirm_password`. The
/// proof travels in a JSON body, never the query string a proxy logs, and is
/// asked for once rather than with each of up to 64 chunks.
///
/// One ticket exists at a time. Issuing one revokes the last, so an upload
/// another confirmed request has superseded is refused at its next chunk rather
/// than spliced into; and without a ticket a chunk is refused before a byte is
/// written, so no unconfirmed request can start, extend or complete an upload.
pub async fn db_restore_authorize(
    _: Admin,
    State(app): State<Shared>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(proof): Json<RestoreProof>,
) -> Response {
    if proof.current_password.is_empty() {
        return bad("current password is required");
    }
    let ip = client_ip(&headers, peer.ip());
    if let Err(refused) = crate::auth::confirm_password(&app, ip, &proof.current_password) {
        return refused.into_response();
    }
    let ticket = random_token();
    *app.restore_upload.lock().unwrap_or_else(|e| e.into_inner()) =
        Some(RestoreUpload { digest: crate::auth::sha256(&ticket), touched: std::time::Instant::now() });
    ([(header::CACHE_CONTROL, "no-store")], Json(json!({"ticket": ticket}))).into_response()
}

/// The digest of the live ticket `headers` carry, refreshing its idle clock, or
/// `None` when they carry no ticket, a superseded one or an expired one. A wrong
/// ticket leaves the live one alone: otherwise any request could cancel an
/// upload in progress.
fn restore_ticket(app: &App, headers: &HeaderMap) -> Option<String> {
    let offered = crate::auth::sha256(headers.get(RESTORE_TICKET)?.to_str().ok()?);
    let mut held = app.restore_upload.lock().unwrap_or_else(|e| e.into_inner());
    let now = std::time::Instant::now();
    if held.as_ref().is_some_and(|u| now.saturating_duration_since(u.touched) >= RESTORE_TICKET_IDLE) {
        *held = None;
    }
    let upload = held.as_mut().filter(|u| u.digest == offered)?;
    upload.touched = now;
    Some(offered)
}

/// Removes the file of an upload nobody can continue: one whose ticket idled
/// out, or one left by a hub that stopped mid-upload. Run by housekeeping.
///
/// A chunk extends that file only under a live ticket, and a ticket only expires
/// when a later request notices; an abandoned upload has no later request, so
/// up to [`crate::db::MAX_ARCHIVE`] stayed beside the database until the next
/// restore overwrote it. The ticket lock is held across the removal, so no
/// upload can begin between the check and the unlink.
pub fn discard_abandoned_upload(app: &App) {
    let mut held = app.restore_upload.lock().unwrap_or_else(|e| e.into_inner());
    let now = std::time::Instant::now();
    if held.as_ref().is_some_and(|u| now.saturating_duration_since(u.touched) < RESTORE_TICKET_IDLE) {
        return;
    }
    *held = None;
    let _ = std::fs::remove_file(format!("{}.upload", app.db.file()));
}

/// Spends the ticket whose digest is `digest`, if it is still the live one. The
/// upload it licensed is about to be acted on; a second restore needs a second
/// confirmation, and an upload superseded while its last chunk was in flight
/// must not be acted on at all.
fn spend_restore_ticket(app: &App, digest: &str) -> bool {
    let mut held = app.restore_upload.lock().unwrap_or_else(|e| e.into_inner());
    if held.as_ref().is_some_and(|u| u.digest == digest) {
        *held = None;
        return true;
    }
    false
}

/// Replaces the live database with an uploaded backup, one chunk per request.
///
/// Every chunk carries the ticket from `db_restore_authorize`; see there. The
/// upload streams to a file beside the database and is validated in full
/// before a single page is copied; see `backup::extract_and_validate_with`. The archive contains
/// no session rows and the staging database starts with an empty `session`
/// table, so restoring cannot revive a login that was revoked after the archive
/// was taken. The caller is issued a fresh session after the switch.
pub async fn db_restore(
    _: Admin,
    State(app): State<Shared>,
    Query(chunk): Query<Chunk>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    // The panel always sends this type. A form post cannot, so a cross-site
    // `<form>` cannot deliver a chunk even where no Origin reached the hub.
    let octets = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .is_some_and(|essence| essence.trim().eq_ignore_ascii_case("application/octet-stream"));
    if !octets {
        return (
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "restore chunks must be sent as application/octet-stream",
        )
            .into_response();
    }
    // Before a byte is written: an unconfirmed request must not truncate,
    // extend or complete the upload a confirmed one is sending.
    let Some(ticket) = restore_ticket(&app, &headers) else {
        return (StatusCode::FORBIDDEN, "恢复需要先验证当前密码，请重新开始").into_response();
    };
    // One fixed path, which is what allows the file's own length to constitute
    // the entire protocol. There is one ticket per hub, so one upload in flight:
    // a newer confirmation revokes the older upload's ticket.
    let path = format!("{}.upload", app.db.file());
    let received = match receive(&path, &chunk, MAX_RESTORE, body).await {
        Ok(received) => received,
        Err(e) => return bad(&format!("{e:#}")),
    };
    if received < chunk.total {
        return Json(json!({"received": received})).into_response();
    }
    // The last piece may have taken a while to arrive; the ticket it was sent
    // under must still be the live one when the upload is acted on. The file is
    // left where it is: it may already be the newer upload's, which its next
    // chunk truncates or reports as misaligned.
    //
    // ponytail: a piece already in flight when a newer confirmation lands can
    // still append to the newer upload's file. That costs the newer upload a
    // misaligned chunk or a failed archive check, never an unconfirmed switch:
    // only a ticket that is still live may reach `restore`.
    if !spend_restore_ticket(&app, &ticket) {
        return (StatusCode::FORBIDDEN, "恢复需要先验证当前密码，请重新开始").into_response();
    }

    // Moved off the upload name before a byte is read. Splicing costs an upload;
    // what it must not cost is the live database, which without this it could:
    // the other upload would continue appending through its own handle while
    // the archive is validated and the staging database is built, and a file
    // that passed every gate could then be copied over in a different state.
    // Afterwards the other upload's next chunk finds nothing and is told to
    // restart, which is the error it already has for an upload that disappeared.
    //
    // ponytail: the rename itself is not covered by a test. What it changes is
    // which path is open during the read, and reaching that would require a
    // second upload landing inside the copy. What is verified afterwards is that
    // neither name is left behind, in
    // `a_finished_restore_leaves_no_scratch_file_behind`.
    let source = scratch_path(&app, "restoring");
    if let Err(e) = std::fs::rename(&path, &source) {
        let _ = std::fs::remove_file(&path);
        return bad(&format!("上传收齐了却取不到文件：{e}"));
    }

    let outcome = restore(&app, &source).await;
    let _ = std::fs::remove_file(&source);
    match outcome {
        Ok(report) => {
            // Agents authenticate at the handshake, and the tokens they hold may
            // now belong to different nodes, or to none. Dropping the senders ends
            // those loops; each reconnects against the restored database.
            invalidate_snapshot(&app);
            let cookie = match issue_session(&app, &headers) {
                Ok(cookie) => cookie,
                Err(e) => return fail(e),
            };
            with_cookies(Json(json!({"ok": true, "restored": report})), [cookie])
        }
        Err(e) => bad(&format!("{e:#}")),
    }
}

/// Validates the upload and, only once it is a complete database, switches to it.
///
/// The whole thing is one storage call: validating a 256 MiB upload is not
/// runtime work, the rebuild reads and writes the whole file, and the switch
/// itself closes and reopens every connection. `retire_all_then` pauses every
/// connected session and lets its in-flight report finish before the file is
/// replaced, so no old agent write can outlive the restore. The archive carries
/// no session rows and the staging database starts with an empty session table,
/// so the restored data cannot revive a logged-out login.
async fn restore(app: &Shared, path: &str) -> Result<crate::db::BackupReport, anyhow::Error> {
    let (app, source) = (app.clone(), path.to_owned());
    tokio::task::spawn_blocking(move || {
        crate::agent_ws::retire_all_then(&app, || app.db.restore_from(&source))
    })
    .await?
}

/// Drops history beyond the retention window, checkpoints, and rewrites the file
/// when DuckDB reports enough reusable space to justify a copy.
///
/// The operation reports what was actually returned to the filesystem --
/// measured, not estimated -- and says whether the file was rewritten at all.
pub async fn db_maintenance(_: Admin, State(app): State<Shared>) -> Response {
    let keep = app.db.retention_days();
    let app = app.clone();
    let done = tokio::task::spawn_blocking(move || app.db.maintenance(keep)).await;
    match done.map_err(|e| anyhow::anyhow!(e)).and_then(|r| r) {
        Ok(result) => Json(json!({
            "pruned": result.pruned,
            "freed": result.freed,
            "reusable": result.reusable,
            "compacted": result.compacted,
            "size": result.size,
        }))
        .into_response(),
        Err(e) => fail(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::tests::{app, node, peer};
    use crate::auth::{hash_password, sha256};
    use crate::db::Db;
    use serde_json::Value;

    /// The entire chunked-upload protocol: an upload is only ever as long as what
    /// has landed, so a piece continues it, restarts it, or is refused.
    #[tokio::test]
    async fn a_chunk_continues_an_upload_only_where_the_last_one_ended() {
        let path = std::env::temp_dir().join(format!("monitor-chunk-{}", std::process::id()));
        let path = path.to_str().unwrap();
        let piece = |offset, total| Chunk { offset, total };
        let body = |bytes: &'static [u8]| axum::body::Body::from(bytes);

        // Two pieces in order, with the length indicating where the next begins.
        assert_eq!(receive(path, &piece(0, 6), 1024, body(b"abc")).await.unwrap(), 3);
        assert_eq!(receive(path, &piece(3, 6), 1024, body(b"def")).await.unwrap(), 6);
        assert_eq!(std::fs::read(path).unwrap(), b"abcdef");

        // A gap, a rewind and an overshoot all produce the same refusal.
        assert!(receive(path, &piece(9, 12), 1024, body(b"xyz")).await.is_err());
        assert!(receive(path, &piece(3, 12), 1024, body(b"xyz")).await.is_err());
        assert!(receive(path, &piece(6, 7), 1024, body(b"toolong")).await.is_err());
        // None of them modified the file, so the upload can continue.
        assert_eq!(std::fs::metadata(path).unwrap().len(), 6);

        // The ceiling is checked against the declared total, before any bytes
        // arrive.
        assert!(receive(path, &piece(0, 4096), 1024, body(b"a")).await.is_err());
        assert!(receive(path, &piece(0, 0), 1024, body(b"")).await.is_err());

        // Starting over truncates whatever an interrupted attempt left behind.
        assert_eq!(receive(path, &piece(0, 2), 1024, body(b"hi")).await.unwrap(), 2);
        assert_eq!(std::fs::read(path).unwrap(), b"hi");
        std::fs::remove_file(path).unwrap();
    }

    /// Both scratch names a restore uses sit beside the live database, and one left
    /// behind is what the next upload fails on: `receive` refuses a first chunk
    /// that does not align with an existing file.
    ///
    /// This does not cover the rename in `db_restore`, which changes which path is
    /// open during the copy and would require a second upload landing inside it.
    /// It covers the part that outlives the request, which is what a later edit
    /// could silently drop.
    #[tokio::test]
    async fn a_finished_restore_leaves_no_scratch_file_behind() {
        let dir = std::env::temp_dir().join(format!("monitor-restore-{}", &random_token()[..16]));
        std::fs::create_dir_all(&dir).unwrap();
        let live = dir.join("live.db").to_string_lossy().into_owned();
        let app = std::sync::Arc::new(App::for_test(Db::open(&live).unwrap()));
        node(&app, "kept", true);

        // What a restore actually receives: a backup of a hub database.
        let copy = format!("{live}.copy");
        app.db.backup_into(&copy).unwrap();
        let bytes = std::fs::read(&copy).unwrap();
        std::fs::remove_file(&copy).unwrap();

        let done = db_restore(
            Admin,
            State(app.clone()),
            Query(Chunk { offset: 0, total: bytes.len() as u64 }),
            authorized(&app),
            axum::body::Body::from(bytes),
        )
        .await;
        assert_eq!(done.status(), StatusCode::OK);
        assert_eq!(app.db.nodes().unwrap().len(), 1, "the backup went in");

        // The database and the files DuckDB keeps beside it -- its write-ahead
        // log, its spill directory and the lock -- are the only ones that may
        // remain.
        let left: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok().map(|e| e.file_name().to_string_lossy().into_owned()))
            .filter(|name| {
                !matches!(name.as_str(), "live.db" | "live.db.wal" | "live.db.tmp" | "live.db.lock")
            })
            .collect();
        assert!(left.is_empty(), "left beside the database: {left:?}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// An upload whose ticket idled out, or that a stopped hub left behind, has
    /// nobody to finish it; one with a live ticket is still arriving.
    #[test]
    fn an_upload_nobody_can_continue_is_removed_and_a_live_one_is_kept() {
        let dir = std::env::temp_dir().join(format!("romi-upload-{}", random_token()));
        std::fs::create_dir_all(&dir).unwrap();
        let app = App::for_test(crate::db::Db::open(dir.join("romi.duckdb").to_str().unwrap()).unwrap());
        let upload = format!("{}.upload", app.db.file());
        let held = |touched| {
            *app.restore_upload.lock().unwrap() = Some(RestoreUpload { digest: sha256("ticket"), touched });
        };
        let now = std::time::Instant::now();

        std::fs::write(&upload, b"part of an archive").unwrap();
        held(now);
        discard_abandoned_upload(&app);
        assert!(std::path::Path::new(&upload).exists(), "an upload in progress is left alone");

        if let Some(long_ago) = now.checked_sub(RESTORE_TICKET_IDLE) {
            held(long_ago);
            discard_abandoned_upload(&app);
            assert!(!std::path::Path::new(&upload).exists(), "an idled-out upload is removed");
            assert!(app.restore_upload.lock().unwrap().is_none(), "with its ticket");
        }

        std::fs::write(&upload, b"left by a hub that stopped").unwrap();
        *app.restore_upload.lock().unwrap() = None;
        discard_abandoned_upload(&app);
        assert!(!std::path::Path::new(&upload).exists(), "one without a ticket has nobody to finish it");

        app.db.close().unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn octet_stream() -> HeaderMap {
        HeaderMap::from_iter([(header::CONTENT_TYPE, "application/octet-stream".parse().unwrap())])
    }

    /// A chunk's headers under a freshly issued ticket, for tests about what
    /// happens after the password was confirmed.
    fn authorized(app: &App) -> HeaderMap {
        let ticket = random_token();
        *app.restore_upload.lock().unwrap() =
            Some(RestoreUpload { digest: sha256(&ticket), touched: std::time::Instant::now() });
        with_ticket(&ticket)
    }

    fn with_ticket(ticket: &str) -> HeaderMap {
        let mut headers = octet_stream();
        headers.insert(RESTORE_TICKET, ticket.parse().unwrap());
        headers
    }

    async fn authorize(app: &Shared, password: &str) -> Response {
        let proof = RestoreProof { current_password: password.to_owned() };
        db_restore_authorize(Admin, State(app.clone()), peer(), HeaderMap::new(), Json(proof)).await
    }

    async fn ticket_of(response: Response) -> String {
        let body = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
        serde_json::from_slice::<Value>(&body).unwrap()["ticket"].as_str().unwrap().to_owned()
    }

    /// A restore replaces the account and password, so it asks for the current
    /// password exactly as changing them does: the same check, counted against
    /// the same lockout. The proof is a JSON body, not part of the URL.
    #[tokio::test]
    async fn a_restore_ticket_requires_the_current_password() {
        let app = std::sync::Arc::new(app());
        app.db.set("admin_password_hash", &hash_password("the-current-password").unwrap()).unwrap();

        assert_eq!(authorize(&app, "").await.status(), StatusCode::BAD_REQUEST);
        assert_eq!(authorize(&app, "not-the-password").await.status(), StatusCode::FORBIDDEN);
        assert!(app.restore_upload.lock().unwrap().is_none(), "a refusal issues nothing");

        let granted = authorize(&app, "the-current-password").await;
        assert_eq!(granted.status(), StatusCode::OK);
        assert_eq!(granted.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(ticket_of(granted).await.len(), 64);

        // The success above cleared the count, so five more are needed.
        for _ in 0..5 {
            authorize(&app, "not-the-password").await;
        }
        assert_eq!(
            authorize(&app, "the-current-password").await.status(),
            StatusCode::TOO_MANY_REQUESTS,
            "five wrong guesses lock the client out, as on the sign-in page"
        );
    }

    /// Without the live ticket a chunk is refused before a byte is written, so an
    /// unconfirmed request can neither start an upload, truncate or extend a
    /// confirmed one, nor complete it into a restore. A newer confirmation
    /// revokes the older ticket, and finishing spends the ticket.
    #[tokio::test]
    async fn only_the_live_ticket_may_send_restore_chunks() {
        let dir = std::env::temp_dir().join(format!("monitor-restore-ticket-{}", &random_token()[..16]));
        std::fs::create_dir_all(&dir).unwrap();
        let live = dir.join("live.db").to_string_lossy().into_owned();
        let app = std::sync::Arc::new(App::for_test(Db::open(&live).unwrap()));
        app.db.set("admin_password_hash", &hash_password("the-current-password").unwrap()).unwrap();
        let upload = format!("{live}.upload");
        let send = |headers: HeaderMap, offset: u64, bytes: &'static [u8]| {
            let app = app.clone();
            async move {
                db_restore(Admin, State(app), Query(Chunk { offset, total: 8 }), headers, bytes.into()).await
            }
        };

        // No ticket at all: nothing is created.
        assert_eq!(send(octet_stream(), 0, b"abcd").await.status(), StatusCode::FORBIDDEN);
        assert!(!std::path::Path::new(&upload).exists());

        let first = ticket_of(authorize(&app, "the-current-password").await).await;
        assert_eq!(send(with_ticket(&first), 0, b"abcd").await.status(), StatusCode::OK);
        // A forged ticket may neither truncate nor extend it, and does not
        // revoke the real one.
        assert_eq!(send(with_ticket(&random_token()), 0, b"wxyz").await.status(), StatusCode::FORBIDDEN);
        assert_eq!(send(with_ticket(&random_token()), 4, b"wxyz").await.status(), StatusCode::FORBIDDEN);
        assert_eq!(std::fs::read(&upload).unwrap(), b"abcd");

        // A second confirmation supersedes the first upload.
        let second = ticket_of(authorize(&app, "the-current-password").await).await;
        assert_eq!(send(with_ticket(&first), 4, b"efgh").await.status(), StatusCode::FORBIDDEN);
        assert_eq!(std::fs::read(&upload).unwrap(), b"abcd", "the revoked upload went no further");

        // Completing an upload spends the ticket whatever the archive check says
        // (these eight bytes are not a backup), so it cannot be replayed.
        assert_eq!(send(with_ticket(&second), 4, b"efgh").await.status(), StatusCode::BAD_REQUEST);
        assert!(app.restore_upload.lock().unwrap().is_none(), "the ticket is spent");
        assert_eq!(send(with_ticket(&second), 0, b"abcd").await.status(), StatusCode::FORBIDDEN);

        // An idle ticket lapses.
        let idle = authorized(&app);
        app.restore_upload.lock().unwrap().as_mut().unwrap().touched -= RESTORE_TICKET_IDLE;
        assert_eq!(send(idle, 0, b"abcd").await.status(), StatusCode::FORBIDDEN);
        assert!(app.restore_upload.lock().unwrap().is_none());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Only the panel's own type is accepted. A cross-site `<form>` can send a
    /// body only as a form or plain text, so this refuses it even when no
    /// Origin reached the hub to be compared.
    #[tokio::test]
    async fn a_restore_chunk_must_be_an_octet_stream() {
        let dir = std::env::temp_dir().join(format!("monitor-restore-type-{}", &random_token()[..16]));
        std::fs::create_dir_all(&dir).unwrap();
        let live = dir.join("live.db").to_string_lossy().into_owned();
        let app = std::sync::Arc::new(App::for_test(Db::open(&live).unwrap()));
        for kind in
            [None, Some("text/plain"), Some("application/x-www-form-urlencoded"), Some("multipart/form-data")]
        {
            let headers = kind.map_or_else(HeaderMap::new, |kind| {
                HeaderMap::from_iter([(header::CONTENT_TYPE, kind.parse().unwrap())])
            });
            let refused = db_restore(
                Admin,
                State(app.clone()),
                Query(Chunk { offset: 0, total: 4 }),
                headers,
                axum::body::Body::from("abcd"),
            )
            .await;
            assert_eq!(refused.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE, "{kind:?}");
        }
        assert!(!std::path::Path::new(&format!("{live}.upload")).exists(), "nothing was received");
        // Parameters and case do not matter.
        let mut headers = authorized(&app);
        headers.insert(header::CONTENT_TYPE, "Application/Octet-Stream; x=1".parse().unwrap());
        let partial = db_restore(
            Admin,
            State(app.clone()),
            Query(Chunk { offset: 0, total: 8 }),
            headers,
            "abcd".into(),
        )
        .await;
        assert_eq!(partial.status(), StatusCode::OK);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The download streams from a handle whose name is already gone, so neither
    /// a finished nor an abandoned download leaves the snapshot on disk.
    #[test]
    fn a_backup_export_is_unlinked_before_it_is_streamed() {
        use std::io::Read;
        let path = std::env::temp_dir()
            .join(format!("romi-api-export-{}.tar.gz", random_token()))
            .to_string_lossy()
            .into_owned();
        let db = Db::open(":memory:").unwrap();
        let (mut file, size) = export_backup(&db, &path).unwrap();
        assert!(!std::path::Path::new(&path).exists(), "the snapshot has no name on disk");
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).unwrap();
        assert!(size > 0);
        assert_eq!(bytes.len() as u64, size, "the open handle still reads the whole archive");

        // A failed export removes whatever it had written as well.
        std::fs::create_dir_all(format!("{path}/occupied")).unwrap();
        assert!(export_backup(&db, &path).is_err());
        let left = std::path::Path::new(&format!("{path}.partial")).exists();
        let _ = std::fs::remove_dir_all(&path);
        assert!(!left, "no partial archive is left beside it");
    }
}
