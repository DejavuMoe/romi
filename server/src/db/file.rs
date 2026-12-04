//! The database file: readiness, statistics, the backup, restore and maintenance entry
//! points, and the filesystem helpers around it.

use std::sync::atomic::Ordering;

use anyhow::{Context, Result};
use duckdb::OptionalExt;

use super::{backup, BackupReport, Db, Kind, MaintenanceReport, ENGINE_VERSION, TABLES};

impl Db {
    // ---- the database file itself ----

    /// The file this database is open on, empty for `:memory:`.
    pub fn file(&self) -> String {
        self.0.path.clone()
    }

    /// The retention window used by both `prune` and the data page. Stored as
    /// text by the settings form, so a missing or unparsable value falls back to
    /// the default rather than erroring.
    pub fn retention_days(&self) -> i64 {
        self.get("retention_days").and_then(|v| v.parse::<i64>().ok()).unwrap_or(30).clamp(1, 3_650)
    }

    /// A cheap readiness probe: not closed, writer queue present, and a
    /// one-row query still succeeds through a reader connection.
    pub fn health(&self) -> Result<()> {
        self.ensure_open()?;
        if !self.0.writer_alive.load(Ordering::SeqCst) {
            anyhow::bail!("database writer thread has stopped");
        }
        if self.0.sender.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_none() {
            anyhow::bail!("database writer is not accepting work");
        }
        self.read_short(|conn| {
            let one: i64 = conn.query_row("SELECT 1", [], |row| row.get(0))?;
            anyhow::ensure!(one == 1, "unexpected health query result");
            Ok(())
        })
    }

    /// What the panel's data page reads: how much space the file occupies, how
    /// much of that DuckDB reports as reusable, and how far back the history
    /// actually reaches.
    ///
    /// `oldest` against `retention` is the one pair here that can indicate a
    /// fault: history older than the window means `prune` has not been running.
    pub fn stats(&self) -> Result<serde_json::Value> {
        let retention = self.retention_days();
        let file = self.file();
        let engine = ENGINE_VERSION.to_owned();
        let options = self.0.options.clone();
        let counts = self.read_bounded(|conn| {
            let oldest: Option<i64> = conn.query_row(
                "SELECT MIN(ts) FROM (SELECT MIN(ts) AS ts FROM metric UNION ALL SELECT MIN(ts) AS ts FROM ping_record
                 UNION ALL SELECT MIN(ts) AS ts FROM metric_hour UNION ALL SELECT MIN(ts) AS ts FROM ping_hour)",
                [],
                |r| r.get(0),
            )?;
            let mut rows = serde_json::Map::new();
            for table in TABLES {
                let n: i64 = conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))?;
                rows.insert(table.to_owned(), serde_json::json!(n));
            }
            let schema: Option<i64> = conn
                .query_row("SELECT version FROM romi_schema WHERE id=1", [], |r| r.get(0))
                .optional()?;
            // Reusable space inside the file, in bytes. DuckDB reports blocks;
            // the block size is the multiplier. Absent for an in-memory database.
            let (block, free) = if file.is_empty() {
                (0i64, 0i64)
            } else {
                conn.query_row("SELECT block_size, free_blocks FROM pragma_database_size()", [], |r| {
                    Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
                })?
            };
            Ok((oldest, serde_json::Value::Object(rows), schema, block, free))
        })?;
        let (oldest, rows, schema, block, free) = counts;
        Ok(serde_json::json!({
            "path": file,
            "engine": engine,
            "schema": schema,
            "size": bytes_of(&file),
            "wal": bytes_of(&format!("{file}.wal")),
            "free": block * free,
            "oldest": oldest,
            "retention": retention,
            "hourly_retention": 365,
            "rows": rows,
            "memory_limit": options.memory_limit,
            "threads": options.threads,
            "temp_directory": options.temp_directory,
            "queue": self.queue_stats(),
        }))
    }

    /// Writes a consistent, data-only copy of the live database to `dest`.
    ///
    /// The format is a gzipped tar of one Parquet file per persistent table plus
    /// a `manifest.json` describing the application schema version, the engine
    /// that wrote it, and the row count and SHA-256 of every member. It is not a
    /// copy of the database file: DuckDB's file is only consistent together with
    /// its WAL, and a restored catalogue would carry whatever the archive put
    /// there. See `db::backup`.
    ///
    /// This runs on a pooled reader inside one MVCC read transaction. It does
    /// not queue behind the writer, does not drain or refuse telemetry, does not
    /// advance the database generation, and does not disconnect any agent; the
    /// read barrier it holds only prevents the file from being replaced while
    /// the multi-table export is in progress.
    pub fn backup_into(&self, dest: &str) -> Result<BackupReport> {
        backup::write_archive(dest, |work| {
            let _exporting = self.0.exporting.lock().unwrap_or_else(|e| e.into_inner());
            self.read(|conn| backup::export_tables(conn, work))
        })
    }

    /// Validates an archive and reports what it holds, without building or
    /// touching anything.
    #[cfg(test)]
    pub fn check_backup(&self, src: &str) -> Result<BackupReport> {
        backup::inspect(src)
    }

    /// Replaces the live database with an uploaded backup.
    ///
    /// The candidate is validated and rebuilt into a **new** database before the
    /// live one is touched, the switch happens under the maintenance barrier, and
    /// the previous file is kept until the new one is open and answering. On any
    /// failure the original is put back and remains the database in service.
    ///
    /// Every session in the restored file is dropped: a backup carries the
    /// session rows it held when it was taken, and restoring it must not revive
    /// logged-out logins.
    pub fn restore_from(&self, src: &str) -> Result<BackupReport> {
        let src = src.to_owned();
        let inner = self.0.clone();
        self.write_replace(move |ex| backup::restore(ex, &inner, &src))
    }

    /// Retention deletion, WAL checkpoint, and -- when the file still holds
    /// enough reusable space to be worth it -- a real compaction by copying the
    /// database into a fresh file and switching to it.
    ///
    /// The prune and the checkpoint are ordinary non-replacing maintenance: they
    /// do not advance the generation or refuse queued telemetry. Only the
    /// optional final copy replaces the file, and it takes the replacement
    /// barrier for real. `freed` is measured, never estimated: it is the
    /// difference between the bytes on disk before and after.
    pub fn maintenance(&self, keep_days: i64) -> Result<MaintenanceReport> {
        let pruned = self.prune(keep_days)?;
        let inner = self.0.clone();
        let plan =
            self.write(Kind::Maintenance, move |conn| backup::plan_maintenance(conn, &inner, pruned))?;
        if !plan.rewrite {
            return Ok(plan.report);
        }
        let inner = self.0.clone();
        self.write_replace(move |ex| backup::apply_maintenance(ex, &inner, plan))
    }
}

/// A scratch path for `kind`, on the same filesystem as the database when there
/// is one and inside the temporary directory when there is not.
///
/// A database path is a *prefix* here, never a directory: `format!("{base}.x")`
/// on an in-memory hub, whose base is the temporary directory, produces `/tmp.x`
/// -- a path in the root directory, which is writable by nobody.
pub(crate) fn scratch_beside(beside: &str, kind: &str) -> String {
    let name = format!("{kind}-{}", &crate::auth::random_token()[..16]);
    if beside.is_empty() {
        std::env::temp_dir().join(name).to_string_lossy().into_owned()
    } else {
        format!("{beside}.{name}")
    }
}

/// Takes an exclusive advisory lock on `<path>.lock`, or explains who holds it.
///
/// The lock is released when the process exits, including on a crash, because the
/// kernel owns it rather than the file's contents.
pub(super) fn exclusive_lock(path: &str) -> Result<std::fs::File> {
    let lock = format!("{path}.lock");
    let file = std::fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&lock)
        .with_context(|| format!("opening the lock file {lock}"))?;
    own_only(&lock);
    if let Err(e) = file.try_lock() {
        let _ = file.unlock();
        anyhow::bail!(
            "{path} 已被另一个 romi 进程打开（{e}）；DuckDB 只允许一个进程读写同一个数据库文件，\
             请先停掉它，或为这个实例换一个 --db 路径"
        );
    }
    Ok(file)
}

/// Refuses a `--db` file this build cannot open, before the engine touches it.
///
/// Only the first [`DUCKDB_HEADER`] bytes are read, and the file is closed
/// immediately: a multi-gigabyte database must not be loaded into memory just to
/// decide whether it is ours. Any existing file that is not a DuckDB database is
/// refused with the same concise error and left exactly as it was; there is no
/// format-specific handling and nothing is renamed, deleted or overwritten.
/// Puts back a database that a switch moved aside and never replaced, and
/// returns whether it did.
///
/// Replacing the file is two renames: the live database to `<db>.replaced`,
/// then the new file to the live path. A hub killed between them leaves nothing
/// at its path. Opening that as a new, empty database would hide every row
/// behind a fresh administrator password, and the next switch begins by deleting
/// `<db>.replaced`. The file moved aside is the complete database from before
/// the switch, so it is the one to continue with -- the same rollback the switch
/// performs itself when its second rename fails.
pub(super) fn reclaim_interrupted_switch(path: &str) -> Result<bool> {
    let aside = format!("{path}.replaced");
    if std::path::Path::new(path).exists() || !std::path::Path::new(&aside).exists() {
        return Ok(false);
    }
    std::fs::rename(&aside, path)
        .with_context(|| format!("putting back {aside}, left by an interrupted database switch"))?;
    // The log travels with its database; one that never moved is already in place.
    let aside_wal = format!("{aside}.wal");
    if std::path::Path::new(&aside_wal).exists() {
        std::fs::rename(&aside_wal, format!("{path}.wal"))
            .with_context(|| format!("putting back {aside_wal}, left by an interrupted database switch"))?;
    }
    tracing::warn!("{path} was missing and {aside} was put back: a database switch had been interrupted");
    Ok(true)
}

pub(super) fn refuse_foreign_format(path: &str) -> Result<()> {
    /// The smallest prefix that carries DuckDB's storage magic at bytes 8..12.
    const DUCKDB_HEADER: usize = 12;
    let mut file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e).with_context(|| format!("reading the database header of {path}")),
    };
    use std::io::Read;
    let mut head = [0u8; DUCKDB_HEADER];
    let mut filled = 0;
    while filled < DUCKDB_HEADER {
        match file.read(&mut head[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) => return Err(e).with_context(|| format!("reading the database header of {path}")),
        }
    }
    drop(file);
    if filled == 0 {
        // An empty file is a database path waiting for its first write; DuckDB
        // initializes it.
        return Ok(());
    }
    if filled == DUCKDB_HEADER && &head[8..12] == b"DUCK" {
        return Ok(());
    }
    anyhow::bail!(
        "{path} 不是 romi 的 DuckDB 数据库；拒绝在此路径上创建或打开数据库，现有文件不会被修改。请换一个不存在的路径，或换一个有效的 romi 数据库"
    )
}

/// Restricts the database file and its write-ahead log to their owner.
///
/// DuckDB writes the WAL beside the database, and the spill directory holds
/// materialized intermediates of the same rows; each path is restricted
/// explicitly.
pub(crate) fn restrict(path: &str) {
    for file in [path.to_owned(), format!("{path}.wal")] {
        own_only(&file);
    }
}

pub(crate) fn restrict_dir(path: &str) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
    }
    #[cfg(not(unix))]
    let _ = path;
}

pub(crate) fn own_only(file: &str) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    let _ = file;
}

fn bytes_of(file: &str) -> i64 {
    if file.is_empty() {
        return 0;
    }
    std::fs::metadata(file).map(|m| m.len() as i64).unwrap_or(0)
}
