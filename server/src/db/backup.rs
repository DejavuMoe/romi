//! Backup, restore and compaction.
//!
//! # Format
//!
//! A backup is a gzipped tar holding one Parquet file per **persistent** table
//! plus a `manifest.json` that records the application schema version, the engine
//! that wrote it, and each member's row count and SHA-256.
//!
//! Sessions are deliberately absent. They are runtime/security state, not user
//! data: restoring must never revive a login that the operator revoked after the
//! archive was taken. A restored database creates an empty `session` table from
//! the current schema, and backup/restore transforms never touch login state
//! after activation.
//!
//! It is deliberately **not** a copy of the DuckDB file:
//!
//! * A live DuckDB file is only consistent together with its write-ahead log, so
//!   copying the file alone would silently drop the most recent commits.
//! * A restored database file would bring its own catalogue with it. An uploaded
//!   archive could then carry a view, a macro, or a table with a different shape,
//!   and every statement this hub issues afterwards would run against it.
//!
//! Restoring therefore reads the archive as *data*, into a schema this build
//! creates for itself, and never executes anything the archive contains.
//!
//! # Backup snapshot
//!
//! An export runs on a pooled reader inside one DuckDB read transaction, so every
//! table is read from the same MVCC snapshot. It is a normal read: the writer
//! keeps committing telemetry, queued writes are neither drained nor refused, the
//! database generation is not advanced, and no connected agent is disturbed. The
//! only barrier involved is the read side of the file-replacement gate, which
//! keeps the database file from being renamed underneath the transaction.
//!
//! # Restore ordering
//!
//! 1. The archive is validated member by member (paths, counts, sizes, digests,
//!    types) without reading a large member into memory.
//! 2. A complete new database is built in a scratch file: every persistent table
//!    is imported, the session table is forced empty, and row counts, column
//!    names/types and referential integrity are checked.
//! 3. The staging database is checkpointed and closed.
//! 4. The live database is checkpointed; a failure ends the restore there.
//! 5. Only then is the live file replaced, under the replacement barrier: readers
//!    stopped, writer's connection closed, original and its WAL renamed aside,
//!    new file renamed into place and reopened.
//! 6. If step 5 fails at any point the original and its WAL are renamed back and
//!    reopened, and the failure is reported. Once activation has reopened the
//!    new file, no further database mutation is required and nothing that can
//!    materially fail remains.
//!
//! # Archive limits
//!
//! The validator enforces all four resource dimensions explicitly: the compressed
//! upload size, the number of members, the expanded size of each member, and the
//! total expanded size. Members are streamed through a fixed 64 KiB buffer. An
//! archive built by this build has nine Parquet members plus the manifest, so
//! conservative limits reject a compression bomb, several individually valid
//! large members, or an archive with excessive member count before a staging
//! database is built.

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::sync::atomic::Ordering;
#[cfg(test)]
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64};
use std::sync::Arc;

use anyhow::{anyhow, ensure, Context, Result};
use duckdb::Connection;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tracing::{info, warn};

use super::{
    checkpoint, open_connection, own_only, restrict, schema, Exclusive, Inner, ReaderPool, BACKUP_TABLES,
    MAX_ARCHIVE,
};

/// Version 3 adds hourly history; sessions remain excluded.
const BACKUP_FORMAT: i64 = 3;
const KIND: &str = "romi-duckdb-backup";

/// The manifest is the only member held in memory; its size is bounded twice
/// (declared tar size and bytes actually read).
const MAX_MANIFEST: u64 = 1024 * 1024;
/// One Parquet member may not exceed this once expanded.
const MAX_MEMBER: u64 = 256 * 1024 * 1024;
/// Total expanded size across every member, including the manifest.
const MAX_TOTAL_EXPANDED: u64 = 1024 * 1024 * 1024;
/// Maximum member count. The format needs exactly `BACKUP_TABLES + manifest`;
/// a little headroom keeps the constant stable as tables are added.
const MAX_MEMBERS: usize = BACKUP_TABLES.len() + 1;

/// Every resource limit the archive validator applies. Tests lower these to
/// exercise each refusal with small fixtures instead of multi-megabyte archives.
#[derive(Clone, Copy, Debug)]
pub(super) struct ArchiveLimits {
    pub compressed: u64,
    pub members: usize,
    pub member: u64,
    pub total: u64,
    pub manifest: u64,
}

pub(super) const DEFAULT_ARCHIVE_LIMITS: ArchiveLimits = ArchiveLimits {
    compressed: MAX_ARCHIVE,
    members: MAX_MEMBERS,
    member: MAX_MEMBER,
    total: MAX_TOTAL_EXPANDED,
    manifest: MAX_MANIFEST,
};

/// Injected failure point for the backup transaction test: when it equals the
/// number of tables already exported, the next export fails. Test-only.
#[cfg(test)]
pub(super) static FAIL_AFTER_EXPORT: AtomicI64 = AtomicI64::new(-1);
/// Holds an in-progress snapshot after the first table, so a test can mutate the
/// live database and prove the remaining tables still read one snapshot.
/// Test-only.
#[cfg(test)]
pub(super) static TEST_BACKUP_HOLD_NANOS: AtomicU64 = AtomicU64::new(0);
#[cfg(test)]
pub(super) static TEST_BACKUP_ACTIVE: AtomicBool = AtomicBool::new(false);

/// What a backup holds. Returned to the panel after a backup or a restore.
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct BackupReport {
    pub format: i64,
    pub kind: String,
    pub schema: i64,
    pub engine: String,
    pub created_at: i64,
    pub bytes: u64,
    pub rows: BTreeMap<String, i64>,
    /// Whether this build would accept the archive back. An export has no
    /// ceiling, a restore does; see [`write_archive`].
    #[serde(default = "restorable_by_default")]
    pub restorable: bool,
}

/// A manifest written before this field existed describes an archive that was
/// within the limits of its own build, and `inspect` re-derives the answer from
/// the file it is looking at.
fn restorable_by_default() -> bool {
    true
}

/// What one maintenance run did.
#[derive(Serialize, Debug, Clone, Default)]
pub struct MaintenanceReport {
    /// Rows removed by retention.
    pub pruned: usize,
    /// Bytes actually returned to the filesystem, measured before and after.
    pub freed: i64,
    /// Bytes DuckDB reports as reusable inside the file.
    pub reusable: i64,
    /// Whether the file was rewritten. A checkpoint alone cannot shrink it.
    pub compacted: bool,
    /// Size on disk afterwards, main file plus log.
    pub size: i64,
    /// The connection generation after the operation.
    pub generation: u64,
}

/// The checkpoint/measurement half of maintenance, produced on the writer
/// connection without taking the replacement barrier. `rewrite` says whether a
/// second, replacing step is worth taking.
pub(super) struct MaintenancePlan {
    pub report: MaintenanceReport,
    pub rewrite: bool,
    checkpointed: i64,
    /// The temporary `memory_limit` the rewrite needs, when the configured one
    /// is not enough. See [`history_memory_limit`].
    memory_limit: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Manifest {
    format: i64,
    kind: String,
    schema: i64,
    engine: String,
    created_at: i64,
    tables: BTreeMap<String, Member>,
}

#[derive(Serialize, Deserialize)]
struct Member {
    rows: i64,
    sha256: String,
    bytes: u64,
}

// ---- backup ----

/// Writes `dest` from the live database, in two halves. `export` is handed a
/// scratch directory and runs [`export_tables`] into it on a reader connection,
/// inside the read side of the replacement gate. Packing those files into the
/// archive needs neither, and is most of the time a large export takes, so it
/// happens after both have been given back.
pub(super) fn write_archive(
    dest: &str,
    export: impl FnOnce(&str) -> Result<Manifest>,
) -> Result<BackupReport> {
    let work = scratch_dir(dest, "backup")?;
    let outcome = export(&work).and_then(|manifest| pack_archive(dest, &work, manifest));
    let _ = std::fs::remove_dir_all(&work);
    // A failed tar or rename would otherwise leave the half-written archive --
    // already holding the credential tables -- beside the database.
    if outcome.is_err() {
        let _ = std::fs::remove_file(format!("{dest}.partial"));
    }
    outcome
}

/// Copies every backup table to a Parquet file in `work` and describes them.
/// The caller runs this on a reader connection inside the read side of the
/// replacement gate, so the rows are one consistent MVCC snapshot and the file
/// cannot be renamed underneath it.
pub(super) fn export_tables(conn: &Connection, work: &str) -> Result<Manifest> {
    // One snapshot for every table: without the transaction each COPY would see
    // whatever had been committed by the time it started. `Transaction` rolls
    // back on drop, so an error in the middle leaves this connection clean and
    // immediately reusable for normal reads.
    let tx = conn.unchecked_transaction().context("starting the backup read transaction")?;
    let mut members = BTreeMap::new();
    for (number, table) in BACKUP_TABLES.into_iter().enumerate() {
        #[cfg(test)]
        {
            if FAIL_AFTER_EXPORT.load(Ordering::Relaxed) == number as i64 {
                anyhow::bail!("injected backup export failure after {number} table(s)");
            }
            // Hold between statements of one read transaction: the first table
            // has established the MVCC snapshot, and a test mutating the live
            // database here proves later tables still see it.
            if number == 1 {
                let hold = TEST_BACKUP_HOLD_NANOS.load(Ordering::Relaxed);
                if hold > 0 {
                    TEST_BACKUP_ACTIVE.store(true, Ordering::SeqCst);
                    std::thread::sleep(std::time::Duration::from_nanos(hold));
                    TEST_BACKUP_ACTIVE.store(false, Ordering::SeqCst);
                }
            }
        }
        #[cfg(not(test))]
        let _ = number;
        let path = format!("{work}/{table}.parquet");
        let columns = native_columns(&tx, table)?;
        let list = columns.iter().map(|c| c.0.clone()).collect::<Vec<_>>().join(", ");
        tx.execute_batch(&format!(
            "COPY (SELECT {list} FROM {table}) TO '{}' (FORMAT PARQUET)",
            escape(&path)
        ))
        .with_context(|| format!("exporting table {table}"))?;
        let count: i64 = tx.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))?;
        // Sized and hashed while packing: the hash reads the whole file, which
        // is no reason to keep the snapshot open.
        members.insert(table.to_owned(), Member { rows: count, sha256: String::new(), bytes: 0 });
    }
    tx.commit()?;
    Ok(Manifest {
        format: BACKUP_FORMAT,
        kind: KIND.to_owned(),
        schema: schema::SCHEMA_VERSION,
        engine: super::ENGINE_VERSION.to_owned(),
        created_at: crate::clock::now(),
        tables: members,
    })
}

/// Packs the files [`export_tables`] left in `work` into the archive at `dest`.
fn pack_archive(dest: &str, work: &str, mut manifest: Manifest) -> Result<BackupReport> {
    for (table, member) in manifest.tables.iter_mut() {
        let path = format!("{work}/{table}.parquet");
        member.bytes = std::fs::metadata(&path)?.len();
        member.sha256 = file_sha256(&path)?;
    }
    let report = BackupReport {
        format: manifest.format,
        kind: manifest.kind.clone(),
        schema: manifest.schema,
        engine: manifest.engine.clone(),
        created_at: manifest.created_at,
        bytes: 0,
        rows: manifest.tables.iter().map(|(table, member)| (table.clone(), member.rows)).collect(),
        // Set once the archive exists and its size is known.
        restorable: true,
    };
    std::fs::write(format!("{work}/manifest.json"), serde_json::to_vec_pretty(&manifest)?)?;

    // Tar to a temporary name, then rename: a half-written archive is never
    // published under the name a download would pick up.
    let partial = format!("{dest}.partial");
    let _ = std::fs::remove_file(&partial);
    {
        let file = std::fs::File::create(&partial)?;
        let encoder = flate2::write::GzEncoder::new(file, flate2::Compression::fast());
        let mut tar = tar::Builder::new(encoder);
        for name in BACKUP_TABLES
            .iter()
            .map(|t| format!("{t}.parquet"))
            .chain(std::iter::once("manifest.json".to_owned()))
        {
            let path = format!("{work}/{name}");
            let mut file = std::fs::File::open(&path)?;
            let mut header = tar::Header::new_gnu();
            header.set_size(file.metadata()?.len());
            header.set_mode(0o644);
            header.set_mtime(0);
            header.set_cksum();
            tar.append_data(&mut header, &name, &mut file)?;
        }
        tar.into_inner()?.finish()?;
    }
    // The archive is the credential store: password hash, node token digests, the
    // notification tokens and webhook headers.
    own_only(&partial);
    std::fs::rename(&partial, dest)?;
    own_only(dest);
    let mut report = report;
    report.bytes = std::fs::metadata(dest)?.len();
    // An archive this hub cannot read back is worth knowing about now rather
    // than during a restore. The export has no size ceiling of its own -- a
    // refusal here would leave the operator with no backup at all, which is
    // worse than a large one -- so this reports rather than fails.
    report.restorable = report.bytes <= super::MAX_ARCHIVE;
    if !report.restorable {
        warn!(
            "this backup is {} bytes, past the {} this build will accept on restore: keep it, but \
             shorten the retention window or run maintenance before relying on it",
            report.bytes,
            super::MAX_ARCHIVE
        );
    }
    Ok(report)
}

/// Validates an archive without touching anything. Restore validates through
/// `extract_and_validate_with` on its way to building a database; this is the
/// same validation on its own, for the tests of what an archive may contain.
#[cfg(test)]
pub fn inspect(src: &str) -> Result<BackupReport> {
    let work = scratch_dir(src, "inspect")?;
    let outcome = extract_and_validate_with(src, &work, DEFAULT_ARCHIVE_LIMITS).map(|(report, _)| report);
    let _ = std::fs::remove_dir_all(&work);
    outcome
}

/// Unpacks `src` into `work`, refusing anything that is not exactly the archive
/// this build writes, and verifies every member against the manifest.
///
/// Two passes on purpose: the manifest is one member among many and may be the
/// last one in the archive, so the digests cannot be checked while the members
/// are being read. No member larger than [`ArchiveLimits::manifest`] is ever
/// held in memory; all others stream to disk through a fixed buffer.
pub(super) fn extract_and_validate_with(
    src: &str,
    work: &str,
    limits: ArchiveLimits,
) -> Result<(BackupReport, u64)> {
    let compressed = std::fs::metadata(src).map(|m| m.len()).unwrap_or(0);
    ensure!(
        compressed <= limits.compressed,
        "备份文件 {} 超过 {} MiB 的上传上限",
        compressed / 1024 / 1024,
        limits.compressed / 1024 / 1024
    );
    let mut members: Vec<String> = Vec::new();
    let mut expanded_total = 0u64;
    {
        let file = std::fs::File::open(src).with_context(|| format!("reading the backup {src}"))?;
        let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(file));
        let mut count = 0usize;
        for entry in archive.entries().context("this file is not a gzipped tar archive")? {
            let mut entry = entry?;
            count += 1;
            ensure!(count <= limits.members, "备份成员数超过上限 {}", limits.members);
            let name = entry.path()?.to_string_lossy().into_owned();
            ensure!(entry.header().entry_type().is_file(), "备份包含非普通文件成员：{name}");
            ensure!(
                !name.starts_with('/') && !name.contains("..") && !name.contains('\\'),
                "备份成员路径不安全：{name}"
            );
            let is_manifest = name == "manifest.json";
            ensure!(
                is_manifest || BACKUP_TABLES.iter().any(|t| name == format!("{t}.parquet")),
                "备份包含未知成员：{name}"
            );
            ensure!(!members.contains(&name), "备份包含重复成员：{name}");
            let member_limit = if is_manifest { limits.manifest } else { limits.member };
            ensure!(entry.size() <= member_limit, "{name} 超过单个成员上限");
            let path = format!("{work}/{name}");
            let mut out = std::fs::File::create(&path)?;
            let mut buffer = vec![0u8; 64 * 1024];
            let mut written = 0u64;
            loop {
                let n = entry.read(&mut buffer)?;
                if n == 0 {
                    break;
                }
                written += n as u64;
                ensure!(written <= member_limit, "{name} 超过单个成员上限");
                expanded_total =
                    expanded_total.checked_add(n as u64).ok_or_else(|| anyhow!("备份展开总量溢出"))?;
                ensure!(
                    expanded_total <= limits.total,
                    "备份展开总量超过 {} MiB 的上限",
                    limits.total / 1024 / 1024
                );
                out.write_all(&buffer[..n])?;
            }
            ensure!(written == entry.size(), "{name} 的实际大小与归档记录不符");
            out.flush()?;
            drop(out);
            members.push(name);
        }
    }

    ensure!(members.iter().any(|m| m == "manifest.json"), "备份缺少 manifest.json");
    let manifest_path = format!("{work}/manifest.json");
    ensure!(std::fs::metadata(&manifest_path)?.len() <= limits.manifest, "manifest 过大");
    let text = std::fs::read(&manifest_path)?;
    let manifest: Manifest = serde_json::from_slice(&text).context("manifest.json 无法解析")?;
    ensure!(manifest.format == BACKUP_FORMAT, "不支持的备份格式 {}", manifest.format);
    ensure!(manifest.kind == KIND, "这不是 romi 的备份");
    ensure!(
        manifest.schema <= schema::SCHEMA_VERSION,
        "备份来自更新的 romi（schema {}，本版本读取 {}）；请先升级",
        manifest.schema,
        schema::SCHEMA_VERSION
    );
    for table in manifest.tables.keys() {
        ensure!(BACKUP_TABLES.contains(&table.as_str()), "manifest 提到未知表 {table}");
    }
    let mut rows = BTreeMap::new();
    for table in BACKUP_TABLES {
        ensure!(members.contains(&format!("{table}.parquet")), "备份缺少 {table}.parquet");
        let member = manifest.tables.get(table).ok_or_else(|| anyhow!("manifest 里没有 {table} 的记录"))?;
        let path = format!("{work}/{table}.parquet");
        let digest = file_sha256(&path)?;
        ensure!(member.sha256 == digest, "{table}.parquet 的摘要与 manifest 不符");
        let size = std::fs::metadata(&path)?.len();
        ensure!(member.bytes == size, "{table}.parquet 的大小与 manifest 不符");
        rows.insert(table.to_owned(), member.rows);
    }
    Ok((
        BackupReport {
            format: manifest.format,
            kind: manifest.kind,
            schema: manifest.schema,
            engine: manifest.engine,
            created_at: manifest.created_at,
            bytes: std::fs::metadata(src).map(|m| m.len()).unwrap_or(0),
            rows,
            // Reaching here means the file already passed the restore limits.
            restorable: true,
        },
        expanded_total,
    ))
}

/// The names and types of one table as this build declares them.
fn native_columns(conn: &Connection, table: &str) -> Result<Vec<(String, String)>> {
    let mut stmt = conn.prepare(&format!("DESCRIBE SELECT * FROM {table}"))?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    Ok(rows.collect::<duckdb::Result<Vec<_>>>()?)
}

/// Column names only, in declaration order.
fn native_column_names(conn: &Connection, table: &str) -> Result<Vec<String>> {
    Ok(native_columns(conn, table)?.into_iter().map(|(name, _)| name).collect())
}

// ---- restore ----

/// Rebuilds the uploaded archive into a fresh database, then switches to it.
pub(super) fn restore(ex: &mut Exclusive<'_>, inner: &Arc<Inner>, src: &str) -> Result<BackupReport> {
    let staging = scratch_file(&inner.path, "restoring");
    let outcome = (|| -> Result<BackupReport> {
        // The archive has no `romi_id`; the live counters are the only record of
        // ids issued since it was taken.
        let floor = match ex.conn.as_ref() {
            Some(conn) => schema::id_counters(conn)?,
            None => Vec::new(),
        };
        let report = build_staging(inner, src, &staging, &floor)?;
        // Fold the live WAL into its file first, as maintenance does before it
        // switches. A log left beside the database is what the next open of
        // that path replays, and the activation below closes the writer, which
        // is no place to discover that it cannot be flushed.
        if !inner.path.is_empty() {
            if let Some(conn) = ex.conn.as_ref() {
                checkpoint(conn).context("恢复前无法把 WAL 合并进当前数据库；原库未被改动")?;
            }
        }
        activate(ex, inner, &staging)?;
        // Everything a restore has to change -- including session invalidation --
        // happened in the staging database. After activation there is nothing
        // left to mutate, so a successful restore cannot fail after the live
        // file has already been discarded.
        Ok(report)
    })();
    let _ = std::fs::remove_file(&staging);
    let _ = std::fs::remove_file(format!("{staging}.wal"));
    outcome
}

/// Builds and fully validates a new database at `dest` from the archive.
///
/// Everything that can fail happens here, while the live database is still
/// untouched.
fn build_staging(inner: &Arc<Inner>, src: &str, dest: &str, floor: &[(String, i64)]) -> Result<BackupReport> {
    let work = scratch_dir(dest, "staging")?;
    let outcome = (|| -> Result<BackupReport> {
        let (report, expanded) = extract_and_validate_with(src, &work, DEFAULT_ARCHIVE_LIMITS)?;
        // Advisory, not a reservation: the archive's expanded size is known, and
        // a staging database usually needs a small multiple of the Parquet bytes.
        // If statvfs is unavailable this check is skipped; the write path still
        // reports a real failure if the filesystem fills up.
        let staging_dir = std::path::Path::new(dest).parent().and_then(|p| p.to_str()).unwrap_or(".");
        if let Some(free) = available_bytes(staging_dir) {
            let needed = expanded.saturating_mul(2).saturating_add(16 * 1024 * 1024);
            ensure!(
                free >= needed,
                "构建恢复 staging 数据库的可用磁盘空间不足：剩余 {free} 字节，预计至少需要 {needed} 字节"
            );
        }
        let _ = std::fs::remove_file(dest);
        let _ = std::fs::remove_file(format!("{dest}.wal"));
        let indexed_rows = report
            .rows
            .get("metric")
            .copied()
            .unwrap_or(0)
            .saturating_add(report.rows.get("ping_record").copied().unwrap_or(0))
            .saturating_add(report.rows.get("metric_hour").copied().unwrap_or(0))
            .saturating_add(report.rows.get("ping_hour").copied().unwrap_or(0));
        let mut staging_options = inner.options.clone();
        staging_options.memory_limit =
            staging_memory_limit(&inner.options.memory_limit, indexed_rows, memory_ceiling())?;
        let mut conn = open_connection(dest, &staging_options, false)?;
        // A restore rebuilds a fresh database; physical row order is not part of
        // the API. DuckDB otherwise buffers an ordered INSERT long enough to
        // preserve insertion order, which made representative medium/large
        // archives exceed the configured memory_limit while rebuilding
        // ping_record. Streaming keeps the staging build bounded.
        conn.execute_batch("SET preserve_insertion_order=false")
            .context("disabling insertion-order preservation for the restore staging build")?;
        schema::initialize_staging(&mut conn, env!("CARGO_PKG_VERSION"))?;
        for table in BACKUP_TABLES {
            let file = format!("{work}/{table}.parquet");
            // The archive is untrusted input. Comparing the Parquet schema with
            // the one this build declares means a member whose columns are
            // renamed, retyped or reordered is refused rather than coerced.
            let theirs = describe_parquet(&conn, &file)?;
            let mut ours = native_columns(&conn, table)?;
            if report.schema < 3 {
                let added: &[&str] = match table {
                    "node" => &[
                        "traffic_unit",
                        "priority",
                        "bandwidth_up",
                        "bandwidth_down",
                        "has_ipv4",
                        "has_ipv6",
                        "online_since",
                    ],
                    "metric" => &["zram_used", "swap_disk_used", "swapfile_used", "swap_partition_used"],
                    "metric_hour" => &[
                        "tcp_sum",
                        "tcp_samples",
                        "udp_sum",
                        "udp_samples",
                        "procs_sum",
                        "procs_samples",
                        "zram_used_sum",
                        "zram_used_samples",
                        "swap_disk_used_sum",
                        "swap_disk_used_samples",
                        "swapfile_used_sum",
                        "swapfile_used_samples",
                        "swap_partition_used_sum",
                        "swap_partition_used_samples",
                    ],
                    _ => &[],
                };
                ours.retain(|(name, _)| {
                    !added.contains(&name.as_str()) || theirs.iter().any(|(n, _)| n == name)
                });
            }
            if report.schema < 4 && table == "node" && !theirs.iter().any(|(n, _)| n == "expiry_anchor") {
                ours.retain(|(name, _)| name != "expiry_anchor");
            }
            for (name, kind) in &ours {
                match theirs.iter().find(|(n, _)| n == name) {
                    Some((_, their_kind)) if their_kind == kind => {}
                    Some((_, their_kind)) => {
                        anyhow::bail!("{table}.{name} 的类型是 {their_kind}，本版本要求 {kind}")
                    }
                    None => anyhow::bail!("{table} 的数据文件缺少列 {name}"),
                }
            }
            let list = ours.iter().map(|(n, _)| n.clone()).collect::<Vec<_>>().join(", ");
            conn.execute_batch(&format!(
                "INSERT INTO {table} ({list}) SELECT {list} FROM read_parquet('{}')",
                escape(&file)
            ))
            .with_context(|| format!("rebuilding table {table}"))?;
            let count: i64 = conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))?;
            let claimed = report.rows.get(table).copied().unwrap_or(0);
            ensure!(count == claimed, "{table} 期望 {claimed} 行，实际装入 {count} 行");
        }
        // The large-table keys were deferred during the load; build them now
        // that the archive's rows are all present. A duplicate makes this fail,
        // which is the right outcome before activation.
        schema::add_large_table_keys(&conn)?;
        if report.schema < 4 {
            // What the schema 4 migration does to a database in service.
            schema::anchor_expiry_dates(&conn)?;
        }
        // Restore transformation, performed before validation/checkpoint while
        // this is still a scratch database. The format carries no session rows,
        // and this makes the empty state deliberate rather than incidental.
        conn.execute("DELETE FROM session", [])?;
        // An archive from before a feature was withdrawn carries its settings --
        // the GitHub client secret among them -- and restoring it must not bring
        // them back into a database that can no longer show or clear them.
        schema::retire_settings(&conn)?;
        verify_relationships(&conn)?;
        schema::resync_ids(&conn)?;
        schema::raise_ids(&conn, floor)?;
        checkpoint(&conn)?;
        drop(conn);
        restrict(dest);
        Ok(report)
    })();
    let _ = std::fs::remove_dir_all(&work);
    if outcome.is_err() {
        let _ = std::fs::remove_file(dest);
    }
    outcome
}

fn describe_parquet(conn: &Connection, file: &str) -> Result<Vec<(String, String)>> {
    let mut stmt = conn.prepare(&format!("DESCRIBE SELECT * FROM read_parquet('{}')", escape(file)))?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    Ok(rows.collect::<duckdb::Result<Vec<_>>>()?)
}

/// Every relationship the application enforces, checked on the rebuilt rows.
///
/// DuckDB cannot declare a cascading foreign key, so the hub enforces these in
/// the application instead; this is where a backup that would introduce an orphan
/// is caught, before it becomes the live database.
pub(super) fn verify_relationships(conn: &Connection) -> Result<()> {
    let checks = [
        (
            "traffic 指向不存在的节点",
            "SELECT COUNT(*) FROM traffic t LEFT JOIN node n ON n.id=t.node_id WHERE n.id IS NULL",
        ),
        (
            "metric 指向不存在的节点",
            "SELECT COUNT(*) FROM metric m LEFT JOIN node n ON n.id=m.node_id WHERE n.id IS NULL",
        ),
        (
            "metric_hour 指向不存在的节点",
            "SELECT COUNT(*) FROM metric_hour m LEFT JOIN node n ON n.id=m.node_id WHERE n.id IS NULL",
        ),
        (
            "ping_hour 指向不存在的节点",
            "SELECT COUNT(*) FROM ping_hour r LEFT JOIN node n ON n.id=r.node_id WHERE n.id IS NULL",
        ),
        (
            "ping_hour 指向不存在的探测",
            "SELECT COUNT(*) FROM ping_hour r LEFT JOIN ping_task p ON p.id=r.task_id WHERE p.id IS NULL",
        ),
        (
            "ping_node 指向不存在的节点",
            "SELECT COUNT(*) FROM ping_node p LEFT JOIN node n ON n.id=p.node_id WHERE n.id IS NULL",
        ),
        (
            "ping_node 指向不存在的探测",
            "SELECT COUNT(*) FROM ping_node p LEFT JOIN ping_task t ON t.id=p.task_id WHERE t.id IS NULL",
        ),
        (
            "ping_record 指向不存在的节点",
            "SELECT COUNT(*) FROM ping_record r LEFT JOIN node n ON n.id=r.node_id WHERE n.id IS NULL",
        ),
        (
            "ping_record 指向不存在的探测",
            "SELECT COUNT(*) FROM ping_record r LEFT JOIN ping_task p ON p.id=r.task_id WHERE p.id IS NULL",
        ),
        (
            "有节点没有 traffic 行",
            "SELECT COUNT(*) FROM node n LEFT JOIN traffic t ON t.node_id=n.id WHERE t.node_id IS NULL",
        ),
        (
            "node.token_hash 重复",
            "SELECT COUNT(*) FROM (SELECT token_hash FROM node GROUP BY token_hash HAVING COUNT(*) > 1)",
        ),
    ];
    for (what, sql) in checks {
        let n: i64 = conn.query_row(sql, [], |r| r.get(0))?;
        ensure!(n == 0, "备份校验失败：{what}（{n} 行）");
    }
    Ok(())
}

/// Switches the process over to `staging`, which is a complete database.
///
/// For a file-backed hub this renames the original aside, renames the new file
/// into place and reopens; the original is renamed back if anything fails. For an
/// in-memory hub there is no file to swap, so the contents are replaced inside one
/// transaction instead -- the same validation, a different mechanism, and both are
/// exercised by the tests.
fn activate(ex: &mut Exclusive<'_>, inner: &Arc<Inner>, staging: &str) -> Result<()> {
    // The replacement barrier, held here and nowhere earlier: the caller's
    // staging build or compaction copy ran while the database stayed readable,
    // and only the rename-and-reopen below needs every reader out. An export
    // in flight is waited for first, off the gate; see `Inner::exporting`.
    let _exporting = inner.exporting.lock().unwrap_or_else(|e| e.into_inner());
    let _gate = inner.gate.write().unwrap_or_else(|e| e.into_inner());
    if inner.path.is_empty() {
        return replace_contents(ex, staging);
    }
    let live = inner.path.clone();
    let aside = format!("{live}.replaced");
    // A database and its write-ahead log move together. The log is named after
    // the path, so one left behind would be replayed into the file published
    // there next, and removed with it if that file is rolled back.
    let (live_wal, aside_wal) = (format!("{live}.wal"), format!("{aside}.wal"));
    let _ = std::fs::remove_file(&aside);
    let _ = std::fs::remove_file(&aside_wal);

    // Every handle on the old file is closed first. Renaming underneath an open
    // database is how a restore ends up with two writers on two different inodes.
    close_handles(ex, inner);

    // 1. Move the original aside. A failure here has not changed the live path at
    //    all, so reopening is the whole recovery and no data was ever at risk.
    if let Err(e) = std::fs::rename(&live, &aside) {
        return match reopen(inner, Some(&mut *ex.conn)) {
            Ok(()) => Err(anyhow!("无法移开当前数据库（{e}）；原库未被改动")),
            Err(re) => Err(anyhow!("无法移开当前数据库（{e}），且重新打开它也失败（{re:#}）")),
        };
    }
    if let Err(e) = move_if_present(&live_wal, &aside_wal) {
        let _ = std::fs::rename(&aside, &live);
        return match reopen(inner, Some(&mut *ex.conn)) {
            Ok(()) => Err(anyhow!("无法移开当前数据库的 WAL（{e}）；原库未被改动")),
            Err(re) => Err(anyhow!("无法移开当前数据库的 WAL（{e}），且重新打开原库也失败（{re:#}）")),
        };
    }

    // 2. Publish the new file. Failing here leaves the original beside it, and it
    //    is renamed back rather than deleted.
    if let Err(e) = std::fs::rename(staging, &live) {
        let _ = std::fs::rename(&aside, &live);
        let _ = move_if_present(&aside_wal, &live_wal);
        return match reopen(inner, Some(&mut *ex.conn)) {
            Ok(()) => Err(anyhow!("发布新数据库失败（{e}）；已回滚到原数据库")),
            Err(re) => Err(anyhow!("发布新数据库失败（{e}），且回滚后重新打开原库失败（{re:#}）")),
        };
    }

    // 3. Reopen on the new file. This is the last step that can fail, and it is
    //    the one that must leave the hub on its original data if it does.
    match reopen(inner, Some(&mut *ex.conn)) {
        Ok(()) => {
            let _ = std::fs::remove_file(&aside);
            let _ = std::fs::remove_file(&aside_wal);
            info!("database at {live} replaced; the previous file was removed after the switch");
            Ok(())
        }
        Err(e) => {
            warn!("opening the restored database failed ({e:#}); restoring the original file");
            // The log at the live path is the new file's, if it has one: the
            // original's was moved aside with it and comes back with it.
            let _ = std::fs::remove_file(&live);
            let _ = std::fs::remove_file(&live_wal);
            let mut rollback =
                std::fs::rename(&aside, &live).context("renaming the original database back").and_then(
                    |()| move_if_present(&aside_wal, &live_wal).context("renaming the original WAL back"),
                );
            if rollback.is_ok() {
                rollback = reopen(inner, Some(&mut *ex.conn));
            }
            match rollback {
                Ok(()) => Err(anyhow!("恢复失败，已回滚到原数据库：{e:#}")),
                Err(re) => Err(anyhow!("恢复失败且回滚也失败：{e:#}；回滚错误：{re:#}")),
            }
        }
    }
}

/// Closes the writer's connection, the prototype and the read pool. The caller
/// holds the gate exclusively, so no reader can still hold a clone of the pool
/// and the last of these drops closes the database instance.
fn close_handles(ex: &mut Exclusive<'_>, inner: &Arc<Inner>) {
    let writer = ex.conn.take();
    *inner.prototype.lock().unwrap_or_else(|e| e.into_inner()) = None;
    let previous = {
        let mut guard = inner.readers.write().unwrap_or_else(|e| e.into_inner());
        std::mem::replace(&mut *guard, Arc::new(ReaderPool::empty()))
    };
    drop(writer);
    drop(previous);
}

/// Closes the database and opens the same file again, which is the only way to
/// give back memory the engine will not release: the history indexes a node
/// deletion loads stay resident, and `memory_limit` cannot be lowered beneath
/// them. Readers are out for a checkpointed close and an open; nothing is
/// renamed, and the contents are those the caller left.
pub(super) fn recycle(ex: &mut Exclusive<'_>, inner: &Arc<Inner>) -> Result<()> {
    ensure!(!inner.path.is_empty(), "an in-memory database cannot be reopened");
    // Folded into the file first, so the open below has no log to replay.
    checkpoint(ex.conn.as_ref().ok_or_else(|| anyhow!("数据库已关闭"))?)?;
    let _exporting = inner.exporting.lock().unwrap_or_else(|e| e.into_inner());
    let _gate = inner.gate.write().unwrap_or_else(|e| e.into_inner());
    close_handles(ex, inner);
    reopen(inner, Some(&mut *ex.conn)).context("reopening the database")
}

/// Renames `from` to `to`, treating a missing `from` as already done.
fn move_if_present(from: &str, to: &str) -> std::io::Result<()> {
    match std::fs::rename(from, to) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

/// Switch to a database built by a test, so the rollback after a failed reopen is
/// exercised rather than described. Test-only.
#[cfg(test)]
pub(super) fn activate_for_test(db: &super::Db, staging: &str) -> Result<()> {
    let inner = db.inner_handle();
    let staging = staging.to_owned();
    db.write_replace(move |ex| activate(ex, &inner, &staging))
}

/// Replaces an in-memory database's rows with the ones in `staging`, atomically.
///
/// There is no file to swap, so the contents are replaced inside one transaction
/// instead: the same validation, a different mechanism. `staging` already has no
/// session rows, so copying every persistent table and leaving `session` empty
/// completes the restore transform before the transaction commits.
fn replace_contents(ex: &mut Exclusive<'_>, staging: &str) -> Result<()> {
    let conn = ex.conn.as_ref().ok_or_else(|| anyhow!("数据库已关闭"))?;
    conn.execute_batch(&format!("ATTACH '{}' AS restored (READ_ONLY)", escape(staging)))
        .context("attaching the restored database")?;
    let outcome = (|| -> Result<()> {
        let tx = conn.unchecked_transaction()?;
        let copied = (|| -> Result<()> {
            for table in schema::TABLES {
                tx.execute(&format!("DELETE FROM {table}"), [])?;
            }
            for table in BACKUP_TABLES {
                let list = native_column_names(&tx, table)?.join(", ");
                tx.execute_batch(&format!(
                    "INSERT INTO {table} ({list}) SELECT {list} FROM restored.{table}"
                ))?;
            }
            // All fallible mutations happen before the commit: activation must not
            // be followed by another step that can fail.
            schema::resync_ids(&tx)?;
            Ok(())
        })();
        match copied {
            Ok(()) => {
                tx.commit()?;
                Ok(())
            }
            Err(e) => {
                let _ = tx.rollback();
                Err(e)
            }
        }
    })();
    // DETACH is release of a temporary attachment, not part of the restore's
    // durability contract; a failure to detach must not turn a committed restore
    // into a reported failure.
    match outcome {
        Ok(()) => {
            if let Err(e) = conn.execute_batch("DETACH restored") {
                warn!("detaching the restored scratch database failed: {e:#}");
            }
            Ok(())
        }
        Err(e) => {
            let _ = conn.execute_batch("DETACH restored");
            Err(e)
        }
    }
}

/// Opens every handle again on `inner.path`, after the file there changed.
///
/// `writer` is the barrier's own connection slot: the switch took the connection
/// out of it, and a hub that cannot write after a restore has not been restored.
fn reopen(inner: &Arc<Inner>, writer: Option<&mut Option<Connection>>) -> Result<()> {
    let conn = open_connection(&inner.path, &inner.options, false)?;
    let engine = schema::engine_version(&conn)?;
    ensure!(
        engine == super::ENGINE_VERSION,
        "恢复后的数据库由 DuckDB {engine} 写入，本版本只验证过 {}",
        super::ENGINE_VERSION
    );
    let version = schema::stored_version(&conn)?.ok_or_else(|| anyhow!("恢复后的数据库缺少 schema 记录"))?;
    ensure!(version <= schema::SCHEMA_VERSION, "恢复后的数据库 schema {version} 高于本版本");
    restrict(&inner.path);
    let prototype = conn.try_clone()?;
    let writer_conn = conn.try_clone()?;
    let pool = ReaderPool::new(&conn)?;
    *inner.prototype.lock().unwrap_or_else(|e| e.into_inner()) = Some(prototype);
    *inner.readers.write().unwrap_or_else(|e| e.into_inner()) = Arc::new(pool);
    if let Some(slot) = writer {
        *slot = Some(writer_conn);
    }
    Ok(())
}

// ---- maintenance ----

/// Checkpoints the live database, measures reusable space, and decides whether a
/// rewrite is worth it. Runs on the writer connection in autocommit, without the
/// replacement barrier: queued telemetry is neither drained nor refused.
pub(super) fn plan_maintenance(
    conn: &Connection,
    inner: &Arc<Inner>,
    pruned: usize,
) -> Result<MaintenancePlan> {
    let mut report = MaintenanceReport { pruned, ..Default::default() };
    report.generation = inner.generation.load(Ordering::SeqCst);
    if inner.path.is_empty() {
        // Nothing on disk to reclaim.
        checkpoint(conn)?;
        return Ok(MaintenancePlan { report, rewrite: false, checkpointed: 0, memory_limit: None });
    }
    let before = on_disk(&inner.path);
    checkpoint(conn)?;
    let after_checkpoint = on_disk(&inner.path);
    let (block, free): (i64, i64) =
        conn.query_row("SELECT block_size, free_blocks FROM pragma_database_size()", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?;
    report.reusable = block * free;
    report.freed = (before - after_checkpoint).max(0);
    report.size = after_checkpoint;
    // A copy costs a full rewrite and needs room for a second file. Below one
    // block-sized MiB of reusable space that is not worth doing, and the caller is
    // told the space was not returned rather than being given an estimate.
    let threshold = 4 * 1024 * 1024;
    let rewrite = report.reusable >= threshold;
    // Decided here, before the replacing half drains the writer queue: a copy
    // this host cannot afford is refused while nothing has been touched.
    let memory_limit = if rewrite {
        let rows = indexed_history_rows(conn)?;
        history_memory_limit(&inner.options.memory_limit, rows, host_memory(), |needed, cap| {
            anyhow!(
                "压缩这个数据库需要约 {needed} MiB 内存，但本机可用预算约 {cap} MiB；已完成清理与 CHECKPOINT，未压缩。\
                 请缩短保留期后再维护、在更大的主机上恢复备份，或提高 --db-memory"
            )
        })?
    } else {
        None
    };
    Ok(MaintenancePlan { report, rewrite, checkpointed: after_checkpoint, memory_limit })
}

/// Performs the replacing half of maintenance: copy the live database into a
/// fresh file and switch to it. Only called when [`plan_maintenance`] decided a
/// rewrite is worth it, and therefore only when queued writes may be refused.
pub(super) fn apply_maintenance(
    ex: &mut Exclusive<'_>,
    inner: &Arc<Inner>,
    plan: MaintenancePlan,
) -> Result<MaintenanceReport> {
    let MaintenancePlan { mut report, checkpointed, memory_limit, .. } = plan;
    let staging = scratch_file(&inner.path, "compacting");
    let outcome = (|| -> Result<()> {
        let conn = ex.conn.as_ref().ok_or_else(|| anyhow!("数据库已关闭"))?;
        let _ = std::fs::remove_file(&staging);
        let current: String = conn.query_row("SELECT current_database()", [], |r| r.get(0))?;
        if let Some(limit) = &memory_limit {
            conn.execute_batch(&format!("SET memory_limit='{}'", escape(limit)))
                .context("raising memory_limit for the compaction")?;
        }
        conn.execute_batch(&format!("ATTACH '{}' AS compacted", escape(&staging)))?;
        // Quoted: the database name is derived from the file name, which for an
        // operator's `romi-prod.db` is not a bare identifier.
        let copied = conn.execute_batch(&format!("COPY FROM DATABASE {} TO compacted", quote(&current)));
        // Detached whether or not the copy worked: a failed copy must not leave
        // the staging file attached to the live database.
        let detached = conn.execute_batch("DETACH compacted");
        // Back to the configured ceiling whatever happened. After a successful
        // switch the reopened connections start from the configured value anyway.
        if memory_limit.is_some() {
            if let Err(e) =
                conn.execute_batch(&format!("SET memory_limit='{}'", escape(&inner.options.memory_limit)))
            {
                warn!("restoring memory_limit after the compaction copy failed: {e:#}");
            }
        }
        copied.context("compacting the database into a new file")?;
        detached.context("detaching the compacted file")?;
        checkpoint(conn)?;
        activate(ex, inner, &staging)
    })();
    let _ = std::fs::remove_file(&staging);
    let _ = std::fs::remove_file(format!("{staging}.wal"));
    outcome?;

    report.compacted = true;
    report.size = on_disk(&inner.path);
    report.freed += (checkpointed - report.size).max(0);
    // `run_replace` advances the generation after this returns; reporting the
    // post-operation value makes the figure consistent with what callers see.
    report.generation = inner.generation.load(Ordering::SeqCst) + 1;
    info!(
        "database compacted: {} bytes returned to the filesystem, {} bytes now on disk",
        report.freed, report.size
    );
    Ok(report)
}

// ---- helpers ----

/// A temporary memory ceiling for the staging database.
///
/// The service `memory_limit` is sized for normal query/ingest operation, but a
/// restore rebuilds bulk history and materializes the primary-key ART indexes in
/// one place. Restoring a medium archive under the default 512 MiB failed before
/// even the row counts could be validated. The staging build therefore gets a
/// ceiling derived from the archive's indexed row counts: a bounded base plus a
/// conservative per-row allowance. If even that does not fit the host memory
/// budget, restore refuses with an actionable error instead of being OOM-killed.
///
/// The staging database is a second instance beside the one in service, which
/// keeps its own ceiling for the whole build. The budget is therefore three
/// quarters of `host` bytes less the configured ceiling -- and never less than
/// that ceiling, so an archive that fits the normal one is always accepted.
pub(super) fn staging_memory_limit(configured: &str, indexed_rows: i64, host: Option<u64>) -> Result<String> {
    const BASE: u64 = 256 * 1024 * 1024;
    const PER_ROW: u64 = 64;
    let configured = parse_size(configured).unwrap_or(BASE);
    let needed = BASE.saturating_add((indexed_rows.max(0) as u64).saturating_mul(PER_ROW));
    let system_cap =
        host.map(|bytes| (bytes.saturating_mul(3) / 4).saturating_sub(configured)).unwrap_or(u64::MAX);
    let cap = system_cap.max(configured);
    ensure!(
        needed <= cap,
        "恢复这个归档需要约 {} MiB 的 staging 内存，但本机可用预算约 {} MiB；\
         请释放内存、在更大的主机上恢复，或提高 --db-memory",
        needed / 1024 / 1024,
        cap / 1024 / 1024
    );
    let chosen = configured.max(needed).min(cap);
    if chosen > configured {
        warn!(
            "restore staging uses a temporary memory_limit of {} MiB (configured {}); \
             the primary-key build for {} indexed history rows needs more than normal service",
            chosen / 1024 / 1024,
            configured / 1024 / 1024,
            indexed_rows
        );
    }
    Ok(format!("{}MiB", chosen / 1024 / 1024))
}

/// Rows in the four history tables that carry a primary key.
pub(super) fn indexed_history_rows(conn: &Connection) -> Result<i64> {
    Ok(conn.query_row(
        "SELECT (SELECT COUNT(*) FROM metric) + (SELECT COUNT(*) FROM ping_record)
              + (SELECT COUNT(*) FROM metric_hour) + (SELECT COUNT(*) FROM ping_hour)",
        [],
        |r| r.get(0),
    )?)
}

/// A temporary memory ceiling for an operation that loads or rebuilds the
/// primary-key indexes of the history tables, or `None` when the configured
/// one is enough. Two operations do: the compaction copy, which rebuilds them
/// in the new file, and deleting a node, which removes its keys from them.
///
/// When either runs out of memory while committing, DuckDB 2.0 invalidates the
/// whole instance, so the operation is sized before it starts. Measured with
/// DuckDB 2.0.1 at eight threads: the copy of 3.0 M indexed rows completed at
/// 384 MB; 10.8 M failed at 512 MB and completed at 640 MB; 13.0 M failed at
/// 768 MB and completed at 896 MB. Deleting one of 100 nodes from 13.0 M rows
/// failed at 512 MB and completed at 768 MB. A 128 MiB base plus 80 bytes per
/// indexed row covers the largest of these with about 30 % to spare
/// (1,120 MiB for 13.0 M rows).
///
/// The ceiling is capped like the restore staging budget: the larger of the
/// configured value and three quarters of `host` bytes. An operation that needs
/// more is refused with the error `refuse` builds from the needed and available
/// MiB, before anything is changed.
pub(super) fn history_memory_limit(
    configured: &str,
    indexed_rows: i64,
    host: Option<u64>,
    refuse: impl FnOnce(u64, u64) -> anyhow::Error,
) -> Result<Option<String>> {
    const BASE: u64 = 128 * 1024 * 1024;
    const PER_ROW: u64 = 80;
    let configured_bytes = parse_size(configured).unwrap_or(0);
    let needed = BASE.saturating_add((indexed_rows.max(0) as u64).saturating_mul(PER_ROW));
    if needed <= configured_bytes {
        return Ok(None);
    }
    let cap = host.map(|bytes| bytes.saturating_mul(3) / 4).unwrap_or(u64::MAX).max(configured_bytes);
    if needed > cap {
        return Err(refuse(needed / 1024 / 1024, cap / 1024 / 1024));
    }
    let mib = needed.div_ceil(1024 * 1024);
    warn!(
        "using a temporary memory_limit of {mib} MiB (configured {configured}) for the keys of \
         {indexed_rows} indexed history rows"
    );
    Ok(Some(format!("{mib}MiB")))
}

/// Makes a node deletion report that its raised ceiling could not be lowered,
/// which otherwise takes a history too large for a unit test. Only tests set it.
pub(super) static TEST_LIMIT_STUCK: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Test-only override of the host memory [`history_memory_limit`] sees, in bytes;
/// zero means the real figure.
#[cfg(test)]
pub(super) static TEST_HOST_MEMORY: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub(super) fn host_memory() -> Option<u64> {
    #[cfg(test)]
    {
        let injected = TEST_HOST_MEMORY.load(Ordering::SeqCst);
        if injected > 0 {
            return Some(injected);
        }
    }
    memory_ceiling()
}

/// Parse a DuckDB size string such as `512MB`, `2GiB`, or `64M`.
fn parse_size(text: &str) -> Option<u64> {
    let text = text.trim();
    let split = text.find(|c: char| !(c.is_ascii_digit() || c == '.')).unwrap_or(text.len());
    let number: f64 = text[..split].parse().ok()?;
    if !number.is_finite() || number <= 0.0 {
        return None;
    }
    let unit = text[split..].trim().to_ascii_lowercase();
    let multiplier = match unit.as_str() {
        "b" => 1.0,
        "kb" | "kib" | "k" => 1024.0,
        "mb" | "mib" | "m" => 1024.0 * 1024.0,
        "gb" | "gib" | "g" => 1024.0 * 1024.0 * 1024.0,
        "tb" | "tib" | "t" => 1024.0 * 1024.0 * 1024.0 * 1024.0,
        _ => return None,
    };
    Some((number * multiplier) as u64)
}

/// The memory this process may use, when the host can report it: the least of
/// the physical total, the total `/proc/meminfo` shows and every cgroup limit
/// that applies. The physical figure alone is the machine's, not the hub's --
/// under a systemd `MemoryMax=` or inside a container it can be many times
/// what the kernel will allow before it kills the process. Unknown hosts skip
/// the budget check and let DuckDB report an allocation failure.
#[cfg(unix)]
fn memory_ceiling() -> Option<u64> {
    let pages = unsafe { libc::sysconf(libc::_SC_PHYS_PAGES) };
    let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    let physical = (pages > 0 && page > 0).then(|| (pages as u64).saturating_mul(page as u64));
    // A container runtime that virtualises /proc reports its own limit here
    // while the syscall still answers for the machine.
    let meminfo = std::fs::read_to_string("/proc/meminfo").ok().and_then(|text| meminfo_total(&text));
    let cgroup = std::fs::read_to_string("/proc/self/cgroup")
        .ok()
        .and_then(|text| cgroup_memory_limit(&text, std::path::Path::new("/sys/fs/cgroup")));
    [physical, meminfo, cgroup].into_iter().flatten().min()
}

#[cfg(not(unix))]
fn memory_ceiling() -> Option<u64> {
    None
}

/// `MemTotal` from the text of `/proc/meminfo`, in bytes.
pub(super) fn meminfo_total(text: &str) -> Option<u64> {
    let line = text.lines().find_map(|line| line.strip_prefix("MemTotal:"))?;
    let kib: u64 = line.trim().strip_suffix("kB")?.trim().parse().ok()?;
    Some(kib.saturating_mul(1024))
}

/// The smallest memory limit among the cgroups this process is in, given the
/// text of `/proc/self/cgroup` and the directory cgroups are mounted under.
///
/// A limit set on any ancestor applies as well, so each path is walked up to
/// its mount. Version 2 is the line with no controller list and keeps the
/// limit in `memory.max`, which reads `max` when there is none; version 1 has
/// a `memory` controller mounted in its own directory, and reports no limit as
/// a number larger than any machine.
pub(super) fn cgroup_memory_limit(proc_cgroup: &str, mount: &std::path::Path) -> Option<u64> {
    let mut least: Option<u64> = None;
    for line in proc_cgroup.lines() {
        let mut fields = line.splitn(3, ':');
        let (Some(_), Some(controllers), Some(path)) = (fields.next(), fields.next(), fields.next()) else {
            continue;
        };
        let (base, file) = if controllers.is_empty() {
            (mount.to_path_buf(), "memory.max")
        } else if controllers.split(',').any(|name| name == "memory") {
            (mount.join("memory"), "memory.limit_in_bytes")
        } else {
            continue;
        };
        // A path that climbs is one seen from outside its own namespace; the
        // files it names are not this process's.
        let path = std::path::Path::new(path.trim_start_matches('/'));
        if path.components().any(|part| !matches!(part, std::path::Component::Normal(_))) {
            continue;
        }
        let mut dir = base.join(path);
        while dir.starts_with(&base) {
            let limit =
                std::fs::read_to_string(dir.join(file)).ok().and_then(|text| text.trim().parse().ok());
            least = [least, limit].into_iter().flatten().min();
            if dir == base || !dir.pop() {
                break;
            }
        }
    }
    least
}

/// Advisory free space for the filesystem holding `path`, in bytes.
///
/// `statvfs` is a snapshot, not a reservation: another writer can consume the
/// space between this check and the rename. It is still useful to reject an
/// archive whose expanded size plainly cannot fit before building a staging
/// database. `None` means the platform cannot answer and the check is skipped.
#[cfg(unix)]
fn available_bytes(path: &str) -> Option<u64> {
    use std::ffi::CString;
    let path = CString::new(path).ok()?;
    // SAFETY: `statvfs` initializes the struct on success; on failure the zeroed
    // value is never read.
    let mut stats: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(path.as_ptr(), &mut stats) };
    if rc != 0 {
        return None;
    }
    // `f_frsize` is the fragment size on Linux; some filesystems report zero
    // there and expect `f_bsize` instead.
    let unit = if stats.f_frsize > 0 { stats.f_frsize as u64 } else { stats.f_bsize as u64 };
    (stats.f_bavail as u64).checked_mul(unit)
}

#[cfg(not(unix))]
fn available_bytes(_: &str) -> Option<u64> {
    None
}

fn on_disk(file: &str) -> i64 {
    bytes_of(file) + bytes_of(&format!("{file}.wal"))
}

fn bytes_of(file: &str) -> i64 {
    std::fs::metadata(file).map(|m| m.len() as i64).unwrap_or(0)
}

fn file_sha256(path: &str) -> Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        hasher.update(&buffer[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// A scratch directory beside the database, so a backup or a rebuild lands on a
/// filesystem with room for it. Created owner-only.
fn scratch_dir(beside: &str, kind: &str) -> Result<String> {
    let path = super::scratch_beside(beside, kind);
    std::fs::create_dir_all(&path)?;
    super::restrict_dir(&path);
    Ok(path)
}

/// A scratch file name beside the database. The file itself is not created: the
/// callers each create it themselves and refuse to do so over an existing one.
pub(crate) fn scratch_file(beside: &str, kind: &str) -> String {
    format!("{}.duckdb", super::scratch_beside(beside, kind))
}

/// A double-quoted identifier.
fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// Single-quoted SQL literal. Paths here are built from a random token and a path
/// the operator supplied, so a quote is escaped rather than assumed absent.
fn escape(path: &str) -> String {
    path.replace('\'', "''")
}
