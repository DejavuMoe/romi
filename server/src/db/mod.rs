//! DuckDB storage.
//!
//! # Concurrency
//!
//! DuckDB allows exactly one read-write process per database file, and within
//! that process it uses MVCC: many connections, one writer at a time. That maps
//! onto a hub directly, and this module implements it as separate paths rather
//! than one global mutex.
//!
//! * **One writer thread** owns the writing connection. Every mutation is a
//!   closure sent down a bounded channel ([`WRITER_QUEUE`]) and answered after
//!   the commit, so a caller never learns of a write that did not happen. The
//!   thread takes one job, drains up to [`BATCH_OPS`] already-queued telemetry
//!   jobs behind it, and commits them in **one transaction** -- group commit.
//!   Filling the channel is the backpressure: `send` blocks rather than growing
//!   an unbounded queue.
//! * **A small pool of read connections** ([`READERS`]) serves analytical
//!   queries. A reader never waits for the writer's transaction, and a long
//!   history query cannot park every other reader behind one connection lock.
//!   DuckDB's MVCC gives each query a consistent snapshot. A backup export also
//!   runs here: [a multi-table read transaction](backup::export_tables) sees one
//!   committed snapshot without refusing or replacing queued telemetry, and
//!   gives the connection back before the archive is packed.
//! * **A replacement barrier** (`RwLock`) excludes readers while the database
//!   file is renamed, and the writer thread drains and refuses everything
//!   already queued at that point. Only operations that really replace the file
//!   take this path; a backup snapshot, a checkpoint and retention pruning do
//!   not. The barrier covers the swap alone: a restore's staging build and a
//!   compaction's copy are the long halves, and they run against a database that
//!   stays readable throughout.
//!
//! Waiting does not block a Tokio core worker: the API layer calls the history,
//! backup and maintenance methods and the mutation routes from `spawn_blocking`.
//! The agent socket does the same for every report and for the reconnect that
//! waits out the previous session's report, so a writer held for minutes by a
//! compaction or restore parks blocking-pool threads, not the runtime; the
//! writer's own waiting happens on its own thread. Two writes still wait inline
//! in their handlers: the session a sign-in creates and the one reissued after
//! a restore.
//! Indexed point reads -- [`Db::get`], [`Db::session_valid`], [`Db::node`] --
//! are called inline from async handlers on purpose: they are a single index
//! lookup on the prototype connection, and a `spawn_blocking` hop per request
//! would cost more than the read. They are not free of the barrier, so the swap
//! above is kept to a rename rather than a rebuild.
//!
//! # Durability
//!
//! A mutation is acknowledged only after `COMMIT` returns. Accepted telemetry
//! that has not yet committed lives only in this process's queue; the
//! uncommitted window is at most [`WRITER_QUEUE`] queued operations plus the
//! [`BATCH_OPS`] the writer already took, and those are lost if the process dies
//! before the commit -- which is the same guarantee the agents' next report
//! repairs, since every report carries absolute counters.
//!
//! One telemetry write's failure costs only that write. DuckDB has no
//! savepoints, so a failing statement poisons its transaction; rather than fail
//! every job sharing that group commit, the batch is rolled back and replayed
//! job by job. See [`writer::run_batch`].

//! # Statements are prepared per use
//!
//! `Connection::prepare_cached` in `duckdb` 1.10505.0 (DuckDB 1.5.5) returned a
//! *stale or torn* result once another connection had committed since the
//! statement was last run: a reader holding a cached `SELECT id, flag, n FROM t`
//! saw `n = 232` after a writer set `n = 999400`, while a freshly prepared
//! statement returned the committed value. Every statement here is therefore
//! prepared per use, at the cost of one plan per statement. `duckdb` 1.20001.0
//! no longer reproduces it; `server/tests/duckdb_engine.rs` records that, and
//! moving to the cache is left to a change that measures it.

use std::any::Any;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::sync::{Arc, Mutex, RwLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use duckdb::{Config, Connection, InterruptHandle, OptionalExt};
use tracing::{error, info};

mod backup;
mod file;
mod history;
mod model;
mod nodes;
mod ping;
#[path = "queries.rs"]
mod queries;
mod schema;
mod sessions;
mod settings;
#[cfg(test)]
mod tests;
mod traffic;
mod writer;

pub use backup::{BackupReport, MaintenanceReport};
use file::{exclusive_lock, refuse_foreign_format};
pub(crate) use file::{own_only, restrict, restrict_dir, scratch_beside};
pub use history::MetricRow;
pub use model::{Node, NodePatch, PingTask, Traffic, TrafficPatch};
pub use schema::{BACKUP_TABLES, ENGINE_VERSION, TABLES};
pub use traffic::{MinuteRow, Seen};
use writer::writer_loop;

/// Operations accepted from callers but not yet committed. Bounded: a caller
/// blocks here rather than letting the queue grow.
const WRITER_QUEUE: usize = 512;
/// The most operations one commit may carry. Bounds both the transaction and the
/// time a caller can spend waiting behind other work.
const BATCH_OPS: usize = 256;
/// The widest span of minute history one prune transaction rolls and deletes.
/// See [`Db::prune`].
const PRUNE_SLICE: i64 = 86_400;

fn batch_capacity() -> usize {
    #[cfg(feature = "bench")]
    if let Some(limit) = std::env::var("ROMI_BENCH_BATCH_OPS").ok().and_then(|v| v.parse::<usize>().ok()) {
        return limit.clamp(1, BATCH_OPS);
    }
    BATCH_OPS
}
/// Analytical read connections. Enough that a slow history query does not
/// serialize the panel behind itself, few enough that DuckDB's own threads are
/// not oversubscribed.
const READERS: usize = 3;
/// Wall-clock bound on a history query. A timed-out HTTP caller cannot cancel a
/// blocking task once it started, so the query itself is interrupted instead of
/// being left to run to completion.
const QUERY_TIMEOUT: Duration = Duration::from_secs(30);
/// The largest archive this build will inspect or restore. The API checks the
/// declared upload total before accepting a byte; the storage layer checks the
/// file again, so a caller that reaches it by another route sees the same limit.
pub const MAX_ARCHIVE: u64 = 256 * 1024 * 1024;

/// Default memory ceiling. A hub is a long-running process on a small VPS, and
/// DuckDB sizes itself from the host otherwise.
const DEFAULT_MEMORY_LIMIT: &str = "512MB";
const DEFAULT_MAX_TEMP: &str = "2GB";

/// Reason a queued job was refused because the database underneath it changed.
const SUPERSEDED: &str = "数据库已被恢复或重建，这次写入没有执行；请重试";

/// Reason a registration was refused for exhausting its window's node budget.
/// Matched by the API so the caller is told 403 rather than 500.
pub const REGISTRATION_FULL: &str = "this window has registered enough nodes";

/// Reason a registration was refused because its window was closed, or replaced
/// by a new one, after its key had been checked. Matched by the API as above.
pub const REGISTRATION_CLOSED: &str = "registration is closed";

/// The registration window a node is created under. Checked inside the insert's
/// transaction: that is the only place the key, the node budget and the insert
/// are one decision.
pub struct RegistrationWindow {
    /// The key the caller presented.
    pub key: String,
    /// When the window it belongs to ends, in unix seconds.
    pub until: i64,
    /// Nodes created at or after this moment count toward `limit`.
    pub since: i64,
    pub limit: i64,
}

// ---- the writer queue ----

type Payload = Box<dyn Any + Send>;
type Reply = SyncSender<Result<Payload>>;
/// A telemetry job's body, callable more than once: after another job in its
/// group commit fails, it is replayed alone rather than rolled back with it.
type Replay = Arc<dyn Fn(&Connection) -> Result<Payload> + Send + Sync>;

/// One job's place in a batch: when it was submitted, where its answer goes,
/// how to replay it alone, and what it returned inside the transaction. The
/// outcome is `None` for a job an earlier failure stopped from running.
type BatchSlot = (Instant, Reply, Option<Replay>, Option<Result<Payload>>);

/// What a job needs from its execution context.
enum Target<'a> {
    /// The writer's own connection: inside the batch transaction for
    /// [`Kind::Batch`], in autocommit for [`Kind::Solo`] and
    /// [`Kind::Maintenance`].
    Conn(&'a Connection),
    /// The writer connection itself plus the queue, for an operation that
    /// replaces the database file.
    Replace(&'a mut Exclusive<'a>),
}

/// State a replacement operation needs: the writer's connection, which it may
/// close and reopen on another file.
pub(crate) struct Exclusive<'a> {
    conn: &'a mut Option<Connection>,
}

/// How a job relates to other work.
#[derive(PartialEq, Eq, Clone, Copy)]
enum Kind {
    /// Telemetry. May share a commit with the jobs around it.
    Batch,
    /// Configuration. Runs alone, so a refusal it produces cannot roll back
    /// anyone else's write.
    Solo,
    /// Maintenance that does not replace the file (checkpoint, measuring
    /// reusable space). Runs in autocommit like [`Kind::Solo`], but queued
    /// telemetry is neither drained nor invalidated.
    Maintenance,
    /// Replaces the database file. Runs with readers excluded, drains queued
    /// writes and advances the database generation.
    Replace,
}

struct Job {
    kind: Kind,
    /// The database generation this job was accepted against. A job whose
    /// generation is stale is refused instead of being applied to a database
    /// that replaced the one it was written for.
    generation: u64,
    /// When the caller submitted it, so the queue-wait instrumentation measures
    /// from submission to final outcome rather than from dequeue.
    enqueued: Instant,
    run: Box<dyn for<'a> FnOnce(Target<'a>) -> Result<Payload> + Send>,
    /// Set for [`Kind::Batch`] jobs only; see [`writer::run_batch`].
    replay: Option<Replay>,
    reply: Reply,
}

/// One read connection and the handle that can cancel a query running on it.
struct Reader {
    conn: Mutex<Connection>,
    interrupt: Arc<InterruptHandle>,
}

struct WatchdogState {
    pending: Vec<(Instant, u64, Arc<InterruptHandle>, Arc<AtomicBool>)>,
    next_ticket: u64,
    stopped: bool,
}

/// One shared timer thread for every bounded query on a [`ReaderPool`], instead
/// of spawning a thread per query. Calling `interrupt` under the state lock
/// guarantees that once `disarm` returns, `fired` already reflects whether an
/// interrupt landed on the connection.
struct Watchdog {
    state: Arc<(Mutex<WatchdogState>, std::sync::Condvar)>,
    thread: Option<JoinHandle<()>>,
}

impl Watchdog {
    fn new() -> Result<Self> {
        let state = Arc::new((
            Mutex::new(WatchdogState { pending: Vec::new(), next_ticket: 0, stopped: false }),
            std::sync::Condvar::new(),
        ));
        let shared = state.clone();
        let thread = std::thread::Builder::new()
            .name("romi-db-watchdog".into())
            .spawn(move || {
                let (lock, wake) = &*shared;
                let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                loop {
                    if guard.stopped {
                        break;
                    }
                    let now = Instant::now();
                    let mut soonest: Option<Instant> = None;
                    guard.pending.retain(|(deadline, _, interrupt, fired)| {
                        if *deadline <= now {
                            interrupt.interrupt();
                            fired.store(true, Ordering::SeqCst);
                            false
                        } else {
                            soonest = Some(soonest.map_or(*deadline, |s| s.min(*deadline)));
                            true
                        }
                    });
                    guard = match soonest {
                        Some(deadline) => {
                            wake.wait_timeout(guard, deadline.saturating_duration_since(Instant::now()))
                                .unwrap_or_else(|e| e.into_inner())
                                .0
                        }
                        None => wake.wait(guard).unwrap_or_else(|e| e.into_inner()),
                    };
                }
            })
            .context("spawning the database query watchdog thread")?;
        Ok(Self { state, thread: Some(thread) })
    }

    fn arm(&self, limit: Duration, interrupt: Arc<InterruptHandle>) -> (u64, Arc<AtomicBool>) {
        let (lock, wake) = &*self.state;
        let fired = Arc::new(AtomicBool::new(false));
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let ticket = guard.next_ticket;
        guard.next_ticket = ticket.wrapping_add(1);
        guard.pending.push((Instant::now() + limit, ticket, interrupt, fired.clone()));
        wake.notify_one();
        (ticket, fired)
    }

    fn disarm(&self, ticket: u64) {
        let (lock, _) = &*self.state;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        guard.pending.retain(|(_, id, ..)| *id != ticket);
    }
}

impl Drop for Watchdog {
    fn drop(&mut self) {
        {
            let (lock, wake) = &*self.state;
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            guard.stopped = true;
            wake.notify_one();
        }
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

struct ReaderPool {
    readers: Vec<Reader>,
    /// The connections nobody is using, by index.
    free: Mutex<Vec<usize>>,
    /// Signalled each time one comes back.
    returned: std::sync::Condvar,
    watchdog: Option<Watchdog>,
}

/// One connection taken out of the pool, handed back when dropped -- also when
/// the query on it panicked.
struct Lease<'a>(&'a ReaderPool, usize);

impl Drop for Lease<'_> {
    fn drop(&mut self) {
        self.0.free.lock().unwrap_or_else(|e| e.into_inner()).push(self.1);
        self.0.returned.notify_one();
    }
}

impl ReaderPool {
    fn new(prototype: &Connection) -> Result<Self> {
        let mut readers = Vec::with_capacity(READERS);
        for _ in 0..READERS {
            let conn = prototype.try_clone()?;
            let interrupt = conn.interrupt_handle();
            readers.push(Reader { conn: Mutex::new(conn), interrupt });
        }
        Ok(Self {
            readers,
            free: Mutex::new((0..READERS).collect()),
            returned: std::sync::Condvar::new(),
            watchdog: Some(Watchdog::new()?),
        })
    }

    /// A pool with no connections, held for the moment a maintenance operation
    /// has the database closed and is renaming files. Nothing can reach it: the
    /// gate is held exclusively for that whole window.
    fn empty() -> Self {
        Self {
            readers: Vec::new(),
            free: Mutex::new(Vec::new()),
            returned: std::sync::Condvar::new(),
            watchdog: None,
        }
    }

    /// Runs `f` on a free connection, waiting only if every one is busy, and
    /// then for whichever is returned first: a caller queued behind one named
    /// connection would sit out a backup export while the other two stood idle.
    ///
    /// `timeout` bounds the work itself rather than the wait: the connection is
    /// interrupted if `f` has not returned by then, so a caller that gave up
    /// cannot leave a scan running for the rest of the day.
    fn query<T>(&self, timeout: Option<Duration>, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        if self.readers.is_empty() {
            anyhow::bail!("数据库正在切换文件，请稍后重试");
        }
        let lease = {
            let mut free = self.free.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                if let Some(idx) = free.pop() {
                    break Lease(self, idx);
                }
                free = self.returned.wait(free).unwrap_or_else(|e| e.into_inner());
            }
        };
        let reader = &self.readers[lease.1];
        let guard = reader.conn.lock().unwrap_or_else(|e| e.into_inner());
        self.run(reader, &guard, timeout, f)
    }

    fn run<T>(
        &self,
        reader: &Reader,
        conn: &Connection,
        timeout: Option<Duration>,
        f: impl FnOnce(&Connection) -> Result<T>,
    ) -> Result<T> {
        let (Some(limit), Some(watchdog)) = (timeout, self.watchdog.as_ref()) else { return f(conn) };
        let (ticket, fired) = watchdog.arm(limit, reader.interrupt.clone());
        let out = f(conn);
        watchdog.disarm(ticket);
        if fired.load(Ordering::SeqCst) {
            // The interrupt may have landed after `f` returned. Draining it here
            // keeps it from cancelling whichever query gets this connection next.
            let _ = conn.execute_batch("SELECT 1");
        }
        out
    }
}

/// What the writer thread knows about the small relations its hot-path writes are
/// guarded by, so those guards cost a hash lookup instead of a query.
///
/// Measured in a release build, one row into a 20 000-row table: a plain insert
/// 97 us, the same insert with a correlated `WHERE EXISTS` 1.6 ms, and with
/// `ON CONFLICT DO UPDATE` 1.8 ms. Neither is affordable on the ingest path, and
/// neither is necessary: every mutation of `node`, `ping_node`, `ping_task`,
/// `metric` and `ping_record` runs on this one thread, so the answers are already
/// here.
///
/// It is also what keeps `metric` and `ping_record` to one row per key: those
/// tables have no primary key (see `schema::HISTORY`), and a write whose minute
/// or stamp may already be stored deletes that row first. A restore checks the
/// same uniqueness on the archive (`backup::verify_history_keys`).
///
/// It is rebuilt from the database whenever a job fails or the file is replaced,
/// so a rolled-back batch cannot leave a stale answer behind.
#[derive(Default)]
struct Guard {
    nodes: HashSet<i64>,
    /// Every (node, task) assignment. Bounded by nodes times probes.
    assignments: HashSet<(i64, i64)>,
    /// The oldest stamp `minutes` and `stamps` answer for. They were loaded
    /// from the rows at or after it, and every later write went through this
    /// thread, so for a stamp at or after it they are exact; a stamp before it
    /// may collide with a row they never saw.
    horizon: i64,
    /// node -> the newest minute a metric row was written for.
    minutes: HashMap<i64, i64>,
    /// (node, task) -> the newest stamp a probe result was filed for.
    stamps: HashMap<(i64, i64), i64>,
}

/// How far back [`Guard::load`] reads the history tables. Reports are stamped
/// with the Hub's clock, so a write lands behind this only after the clock
/// stepped back by more than this; such a write pays a lookup instead.
const GUARD_WINDOW: i64 = 2 * 3600;

impl Guard {
    /// Rebuilds the cache from the database.
    ///
    /// The history tables are read from [`GUARD_WINDOW`] ago only: their `ts`
    /// zone maps skip every older row group, so a start, and the reload after a
    /// failed write, cost what the last two hours hold rather than the whole
    /// retention window.
    fn load(conn: &Connection) -> Result<Self> {
        let mut guard = Guard { horizon: crate::clock::now() - GUARD_WINDOW, ..Guard::default() };
        let mut stmt = conn.prepare("SELECT id FROM node")?;
        for row in stmt.query_map([], |r| r.get::<_, i64>(0))? {
            guard.nodes.insert(row?);
        }
        let mut stmt = conn.prepare("SELECT node_id, task_id FROM ping_node")?;
        for row in stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))? {
            guard.assignments.insert(row?);
        }
        // Only the newest stamp per key is needed: a later result always has a
        // later stamp, and anything older is treated as a possible duplicate.
        let mut stmt = conn.prepare("SELECT node_id, MAX(ts) FROM metric WHERE ts >= ?1 GROUP BY node_id")?;
        for row in stmt.query_map([guard.horizon], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))? {
            let (node, ts) = row?;
            guard.minutes.insert(node, ts);
        }
        let mut stmt = conn.prepare(
            "SELECT node_id, task_id, MAX(ts) FROM ping_record WHERE ts >= ?1 GROUP BY node_id, task_id",
        )?;
        for row in stmt.query_map([guard.horizon], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
        })? {
            let (node, task, ts) = row?;
            guard.stamps.insert((node, task), ts);
        }
        Ok(guard)
    }

    /// Whether a metric row for `node` at `ts` may already exist.
    fn minute_taken(&self, node: i64, ts: i64) -> bool {
        ts < self.horizon || self.minutes.get(&node).is_some_and(|newest| *newest >= ts)
    }

    /// Whether a probe result for `key` at `ts` may already exist.
    fn stamp_taken(&self, key: (i64, i64), ts: i64) -> bool {
        ts < self.horizon || self.stamps.get(&key).is_some_and(|newest| *newest >= ts)
    }

    /// Forgets everything about one task's assignments.
    fn forget_task(&mut self, task_id: i64) {
        self.assignments.retain(|(_, task)| *task != task_id);
        self.stamps.retain(|(_, task), _| *task != task_id);
    }

    /// Forgets everything about one node.
    fn forget_node(&mut self, node_id: i64) {
        self.nodes.remove(&node_id);
        self.assignments.retain(|(node, _)| *node != node_id);
        self.minutes.remove(&node_id);
        self.stamps.retain(|(node, _), _| *node != node_id);
    }
}

/// How the engine was configured, and where its spill files go.
#[derive(Clone, Debug)]
pub struct Options {
    pub memory_limit: String,
    pub threads: i64,
    pub temp_directory: String,
    pub max_temp_size: String,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            memory_limit: DEFAULT_MEMORY_LIMIT.into(),
            // Cap worker threads by what the host actually offers, up to eight.
            // Measured on a sixteen-core benchmark host, the 90-day / 500-node
            // scan fell from ~62 ms to ~38 ms per node query when this cap moved
            // from four to eight, while ingestion correctness during concurrent
            // analytical reads was unchanged. On small virtual machines the cap
            // remains the machine's own core count.
            threads: std::thread::available_parallelism().map(|n| n.get() as i64).unwrap_or(2).min(8),
            temp_directory: String::new(),
            max_temp_size: DEFAULT_MAX_TEMP.into(),
        }
    }
}

pub(crate) struct Inner {
    /// The file this database lives in; empty for an in-memory database.
    path: String,
    /// Held from `open` until the last `Db` handle finishes, which is what makes
    /// the lock a lock.
    lock: Mutex<Option<std::fs::File>>,
    /// Number of live `Db` clones. The writer thread itself only holds a weak
    /// reference, so the count reaching zero is the signal to drain and close.
    handles: std::sync::atomic::AtomicUsize,
    /// Receives one message when the writer has dropped its connection. The
    /// channel is closed on a writer panic too, so a waiter cannot hang.
    writer_done: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
    /// Shared with the job closures, which outlive a borrow of `Inner`.
    guard: Arc<Mutex<Guard>>,
    /// Write-through cache of `setting`, read on every request and stream tick
    /// without locking `prototype` or planning SQL. Mutated only on the writer
    /// thread after commit, and reloaded under the replacement barrier on
    /// restore.
    settings: Arc<RwLock<HashMap<String, String>>>,
    /// Write-through cache of live `session` rows (`token_hash -> expires_at`).
    sessions: Arc<RwLock<HashMap<String, i64>>>,
    options: Options,
    sender: Mutex<Option<SyncSender<Job>>>,
    writer: Mutex<Option<JoinHandle<()>>>,
    prototype: Mutex<Option<Connection>>,
    readers: RwLock<Arc<ReaderPool>>,
    /// Excludes readers while the file is replaced.
    gate: RwLock<()>,
    /// Held by a backup export while it reads, and taken by a file switch
    /// before it asks for the gate. A switch waiting on the gate itself stops
    /// every new read until the export ahead of it is done -- logins, agent
    /// handshakes and the health check included -- so it waits here instead,
    /// where nothing queues behind it.
    exporting: Mutex<()>,
    /// Advanced by every operation that replaces the file.
    generation: AtomicU64,
    /// Set when graceful shutdown starts. New reads and writes are refused
    /// from then on; work already accepted is drained by `close`.
    closed: AtomicBool,
    /// Cleared when the writer loop exits, so readiness checks cannot report a
    /// healthy database on top of a dead writer thread.
    writer_alive: AtomicBool,
    /// Accepted by the writer queue and not yet answered. This is the bounded
    /// uncommitted window (`accepted - completed` while the writer is alive).
    queued: AtomicU64,
    /// Jobs successfully handed to the writer queue.
    accepted: AtomicU64,
    /// Accepted jobs whose result was committed. One increment per operation,
    /// never one per batch.
    committed: AtomicU64,
    /// Accepted jobs that never ran because the database underneath them was
    /// replaced, closed, or refused by the replacement barrier.
    refused: AtomicU64,
    /// Accepted jobs that ran and whose statement or commit failed.
    failed: AtomicU64,
    /// Accepted jobs that have received a final outcome, whatever it was.
    completed: AtomicU64,
    /// Submission attempts that failed before reaching the queue (hub already
    /// closed or writer thread gone).
    submit_failed: AtomicU64,
    /// Successful commit units: each batch `COMMIT` and each successful solo or
    /// maintenance autocommit counts once.
    transactions: AtomicU64,
    /// Group-commit transactions, a subset of `transactions`.
    batch_transactions: AtomicU64,
    /// Operations committed inside batch transactions.
    batch_ops: AtomicU64,
    /// Largest batch ever committed. Failed or refused batches do not set it.
    max_batch_size: AtomicU64,
    /// Submission-to-final-outcome wait over completed jobs, in nanoseconds.
    queue_wait_nanos: AtomicU64,
    queue_wait_max_nanos: AtomicU64,
    /// Transaction duration over successful transaction units, in nanoseconds.
    transaction_nanos: AtomicU64,
    transaction_max_nanos: AtomicU64,
}

impl Inner {
    /// Called by the last `Db` handle. Stops the queue, waits for the writer
    /// connection to drop, then closes readers and the custom lock, in that
    /// order. This is the non-graceful twin of [`Db::close`]: a caller that
    /// simply drops the last handle still cannot release the file while the
    /// writer is using it.
    fn shutdown_after_last_handle(&self) {
        self.closed.store(true, Ordering::SeqCst);
        if let Some(sender) = self.sender.lock().unwrap_or_else(|e| e.into_inner()).take() {
            drop(sender);
        }
        // The writer sends on this channel only after dropping its connection;
        // if it panicked instead, the sender's drop closes the channel.
        if let Some(done) = self.writer_done.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = done.recv();
        }
        if let Some(writer) = self.writer.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = writer.join();
        }
        *self.prototype.lock().unwrap_or_else(|e| e.into_inner()) = None;
        let pool = std::mem::replace(
            &mut *self.readers.write().unwrap_or_else(|e| e.into_inner()),
            Arc::new(ReaderPool::empty()),
        );
        drop(pool);
        let _ = self.lock.lock().unwrap_or_else(|e| e.into_inner()).take();
    }

    /// A handle to the writer's relationship cache, so a job closure can carry it
    /// without holding a borrow of `Inner` for its whole life.
    fn guard_handle(&self) -> Arc<Mutex<Guard>> {
        self.guard.clone()
    }

    /// Rebuilds the relationship cache from the database after a job or a commit
    /// failed. Anything else would let a rolled-back write leave a stale answer
    /// behind, and the next statement would be chosen from it.
    ///
    /// This is also where an invalidated engine shows itself: it runs after
    /// every failed write. See [`exit_if_invalidated`].
    fn reload_guard(&self) {
        let Some(conn) =
            self.prototype.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(|c| c.try_clone())
        else {
            return;
        };
        match conn.map_err(anyhow::Error::from).and_then(|conn| Guard::load(&conn)) {
            Ok(fresh) => *self.guard.lock().unwrap_or_else(|e| e.into_inner()) = fresh,
            Err(e) => {
                exit_if_invalidated(&e);
                error!("rebuilding the write guard failed: {e:#}")
            }
        }
    }

    /// Rebuilds only `nodes` and `assignments` after a failed solo/maintenance
    /// job, which never writes history rows, avoiding unnecessary scans of
    /// `metric` and `ping_record`. Still touches the engine so an invalidated
    /// database is noticed and exited on.
    fn reload_guard_relations(&self) {
        let Some(conn) =
            self.prototype.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(|c| c.try_clone())
        else {
            return;
        };
        let loaded = conn.map_err(anyhow::Error::from).and_then(|conn| {
            let mut nodes = HashSet::new();
            let mut stmt = conn.prepare("SELECT id FROM node")?;
            for row in stmt.query_map([], |r| r.get::<_, i64>(0))? {
                nodes.insert(row?);
            }
            let mut assignments = HashSet::new();
            let mut stmt = conn.prepare("SELECT node_id, task_id FROM ping_node")?;
            for row in stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))? {
                assignments.insert(row?);
            }
            Ok((nodes, assignments))
        });
        match loaded {
            Ok((nodes, assignments)) => {
                let mut guard = self.guard.lock().unwrap_or_else(|e| e.into_inner());
                guard.nodes = nodes;
                guard.assignments = assignments;
            }
            Err(e) => {
                exit_if_invalidated(&e);
                error!("rebuilding the write guard failed: {e:#}")
            }
        }
    }

    /// Reloads the in-memory `setting` and `session` caches from `conn`. Called
    /// under the replacement barrier when the database file or its contents are
    /// replaced so no reader can observe pre-restore credentials or settings.
    pub(super) fn refresh_caches(&self, conn: &Connection) -> Result<()> {
        let settings = load_settings(conn)?;
        let sessions = load_sessions(conn)?;
        *self.settings.write().unwrap_or_else(|e| e.into_inner()) = settings;
        *self.sessions.write().unwrap_or_else(|e| e.into_inner()) = sessions;
        Ok(())
    }
}

/// Whether `e` is DuckDB refusing a database a fatal error has invalidated.
///
/// After a fatal error -- an out-of-memory failure while a commit flushes a
/// table is one -- DuckDB 2.0 marks the database instance invalid and answers
/// every later statement on every connection with "database has been
/// invalidated because of a previous fatal error. The database must be
/// restarted prior to being used again." DuckDB 1.5.5 aborted the process
/// instead ("terminate called after throwing an instance of
/// 'duckdb::FatalException'").
fn is_invalidated(e: &anyhow::Error) -> bool {
    format!("{e:#}").contains("database has been invalidated")
}

/// Exits the Hub when the engine has invalidated its database.
///
/// Nothing in this process can recover it: every read and write fails, health
/// checks report 503, and the process would otherwise stay up in that state.
/// Exiting with a failure status hands the restart to the service manager
/// (`Restart=on-failure`), which is what 1.5.5's abort amounted to. Committed
/// transactions are in the database file or its WAL and are replayed on the
/// next start.
fn exit_if_invalidated(e: &anyhow::Error) {
    if is_invalidated(e) {
        error!("DuckDB invalidated the database after a fatal error; exiting so the service manager restarts the Hub: {e:#}");
        std::process::exit(EXIT_INVALIDATED);
    }
}

/// Exit status for [`exit_if_invalidated`] (EX_SOFTWARE).
const EXIT_INVALIDATED: i32 = 70;

/// The storage engine. Cheap to clone: every clone shares one writer thread and
/// one read pool.
pub struct Db(Arc<Inner>);

impl Clone for Db {
    fn clone(&self) -> Self {
        self.0.handles.fetch_add(1, Ordering::SeqCst);
        Db(self.0.clone())
    }
}

impl Drop for Db {
    fn drop(&mut self) {
        if self.0.handles.fetch_sub(1, Ordering::SeqCst) == 1 {
            // Last handle: deterministic drain and handle shutdown, even though
            // `close` was not called explicitly.
            self.0.shutdown_after_last_handle();
        }
    }
}

impl Db {
    /// The maximum number of probes one node may be assigned. See
    /// [`Db::save_ping_task`].
    pub const MAX_PROBES_PER_NODE: i64 = 64;

    pub fn open(path: &str) -> Result<Self> {
        Self::open_with(path, Options::default())
    }

    pub fn open_with(path: &str, options: Options) -> Result<Self> {
        let memory = path == ":memory:" || path.is_empty();
        // Refused before the engine is handed the file. Only the 12-byte header
        // is read: a multi-gigabyte database must not be loaded into memory just
        // to learn that it is not ours, and a file with somebody else's bytes is
        // left exactly as it was.
        if !memory {
            refuse_foreign_format(path)?;
        }
        // Held for the life of the process. DuckDB locks the database file too,
        // but POSIX advisory locks are per process, so a second hub started from
        // the same process -- or a test that opens the same file twice -- would
        // otherwise get a second, independent database at the same path. This is
        // the check that fails, and it fails before the file is touched.
        let lock = if memory { None } else { Some(exclusive_lock(path)?) };
        // Under the lock, so two hubs cannot both decide to move the same file.
        if !memory && file::reclaim_interrupted_switch(path)? {
            refuse_foreign_format(path)?;
        }

        let mut options = options;
        if options.temp_directory.is_empty() {
            options.temp_directory = if memory {
                std::env::temp_dir()
                    .join(format!("romi-spill-{}", std::process::id()))
                    .to_string_lossy()
                    .into_owned()
            } else {
                format!("{path}.tmp")
            };
        }
        std::fs::create_dir_all(&options.temp_directory)
            .with_context(|| format!("creating the spill directory {}", options.temp_directory))?;
        restrict_dir(&options.temp_directory);

        let conn = open_connection(path, &options, false)?;
        let engine = schema::engine_version(&conn)?;
        anyhow::ensure!(
            engine == ENGINE_VERSION,
            "DuckDB 引擎版本为 {engine}，本服务只验证过 {ENGINE_VERSION}；请安装匹配的构建"
        );
        if !memory {
            restrict(path);
        }
        let mut conn = conn;
        // Empty means a file the engine has just created. A file holding other
        // tables is not ours to initialize; `schema::initialize` refuses it.
        let fresh = schema::user_tables(&conn)? == 0;
        schema::initialize(&mut conn, fresh, env!("CARGO_PKG_VERSION"))?;
        schema::retire_settings(&conn)?;
        // A restored database is stamped when it is built, so this only repairs
        // a counter that somehow lagged the rows -- cheap, and it removes the one
        // way a later insert could collide with an existing id. It never lowers
        // the counter, so an id freed by a deletion stays retired across restarts.
        schema::resync_ids(&conn)?;
        checkpoint(&conn)?;

        let inner = Arc::new(Inner {
            path: if memory { String::new() } else { path.to_owned() },
            lock: Mutex::new(lock),
            handles: std::sync::atomic::AtomicUsize::new(1),
            writer_done: Mutex::new(None),
            guard: Arc::new(Mutex::new(Guard::load(&conn)?)),
            settings: Arc::new(RwLock::new(load_settings(&conn)?)),
            sessions: Arc::new(RwLock::new(load_sessions(&conn)?)),
            options,
            sender: Mutex::new(None),
            writer: Mutex::new(None),
            prototype: Mutex::new(Some(conn.try_clone()?)),
            readers: RwLock::new(Arc::new(ReaderPool::new(&conn)?)),
            gate: RwLock::new(()),
            exporting: Mutex::new(()),
            generation: AtomicU64::new(0),
            closed: AtomicBool::new(false),
            writer_alive: AtomicBool::new(true),
            queued: AtomicU64::new(0),
            accepted: AtomicU64::new(0),
            committed: AtomicU64::new(0),
            refused: AtomicU64::new(0),
            failed: AtomicU64::new(0),
            completed: AtomicU64::new(0),
            submit_failed: AtomicU64::new(0),
            transactions: AtomicU64::new(0),
            batch_transactions: AtomicU64::new(0),
            batch_ops: AtomicU64::new(0),
            max_batch_size: AtomicU64::new(0),
            queue_wait_nanos: AtomicU64::new(0),
            queue_wait_max_nanos: AtomicU64::new(0),
            transaction_nanos: AtomicU64::new(0),
            transaction_max_nanos: AtomicU64::new(0),
        });

        let (sender, queue) = sync_channel::<Job>(WRITER_QUEUE);
        let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
        *inner.writer_done.lock().unwrap_or_else(|e| e.into_inner()) = Some(done_rx);
        // A weak handle, not a strong one: the writer must not keep the database
        // alive by itself. With a strong reference the thread would hold the
        // sender that is supposed to end it, and dropping the last `Db` would
        // leave a thread, a connection and a file lock behind.
        let writer_inner = Arc::downgrade(&inner);
        let handle = std::thread::Builder::new()
            .name("romi-db-writer".into())
            .spawn(move || writer_loop(Some(conn), writer_inner, queue, done_tx))
            .context("spawning the database writer thread")?;
        *inner.sender.lock().unwrap_or_else(|e| e.into_inner()) = Some(sender);
        *inner.writer.lock().unwrap_or_else(|e| e.into_inner()) = Some(handle);
        info!(
            "duckdb {engine} open on {} ({} reader connections, memory_limit {}, temp {})",
            if memory { ":memory:" } else { path },
            READERS,
            inner.options.memory_limit,
            inner.options.temp_directory
        );
        Ok(Self(inner))
    }

    // ---- plumbing ----

    fn ensure_open(&self) -> Result<()> {
        if self.0.closed.load(Ordering::SeqCst) {
            anyhow::bail!("数据库已关闭");
        }
        Ok(())
    }

    fn read<T>(&self, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        self.ensure_open()?;
        let _guard = self.0.gate.read().unwrap_or_else(|e| e.into_inner());
        let pool = self.0.readers.read().unwrap_or_else(|e| e.into_inner()).clone();
        pool.query(None, f)
    }

    /// Reuse the existing prototype connection for short metadata reads. Long
    /// history/backup readers must not queue logins, Agent authentication or live
    /// node lists behind a scan. No extra connection or cache is allocated.
    fn read_short<T>(&self, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        self.ensure_open()?;
        let _guard = self.0.gate.read().unwrap_or_else(|e| e.into_inner());
        let connection = self.0.prototype.lock().unwrap_or_else(|e| e.into_inner());
        f(connection.as_ref().ok_or_else(|| anyhow!("数据库已关闭"))?)
    }

    /// A read whose work is bounded in time. Used by the history and
    /// data-page queries, which are the only ones whose cost grows with how much
    /// history an operator has kept.
    fn read_bounded<T>(&self, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        self.ensure_open()?;
        let _guard = self.0.gate.read().unwrap_or_else(|e| e.into_inner());
        let pool = self.0.readers.read().unwrap_or_else(|e| e.into_inner()).clone();
        pool.query(Some(QUERY_TIMEOUT), f)
    }

    /// Queues an already-built job. `queued` is incremented before the send so
    /// the writer can never answer a job this process still believes is unseen;
    /// `accepted` is incremented only once the send succeeded, so a refused
    /// submission never appears as accepted work.
    fn submit<T: Send + 'static>(&self, job: Job, rx: Receiver<Result<Payload>>) -> Result<T> {
        self.ensure_open()?;
        self.0.queued.fetch_add(1, Ordering::Relaxed);
        let sent = self
            .0
            .sender
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .ok_or_else(|| anyhow!("数据库已关闭"))
            .and_then(|tx| tx.send(job).map_err(|_| anyhow!("数据库写入线程已退出")));
        if let Err(e) = sent {
            self.0.queued.fetch_sub(1, Ordering::Relaxed);
            self.0.submit_failed.fetch_add(1, Ordering::Relaxed);
            return Err(e);
        }
        self.0.accepted.fetch_add(1, Ordering::Relaxed);
        await_reply(rx)
    }

    fn write<T: Send + 'static>(
        &self,
        kind: Kind,
        f: impl FnOnce(&Connection) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let (reply, rx) = sync_channel(1);
        let job = Job {
            kind,
            generation: self.0.generation.load(Ordering::SeqCst),
            enqueued: Instant::now(),
            run: Box::new(move |target| match target {
                Target::Conn(conn) => Ok(Box::new(f(conn)?) as Payload),
                Target::Replace(_) => unreachable!("a connection job is never run as a replacement"),
            }),
            replay: None,
            reply,
        };
        self.submit(job, rx)
    }

    /// Queues a telemetry write that may share a group commit.
    ///
    /// `Fn` rather than `FnOnce`: if another job in the same batch fails, the
    /// batch is rolled back and this one is run again in its own transaction, so
    /// one bad row costs only its own write.
    fn write_batch<T: Send + 'static>(
        &self,
        f: impl Fn(&Connection) -> Result<T> + Send + Sync + 'static,
    ) -> Result<T> {
        let (reply, rx) = sync_channel(1);
        let body: Replay = Arc::new(move |conn| Ok(Box::new(f(conn)?) as Payload));
        let once = body.clone();
        let job = Job {
            kind: Kind::Batch,
            generation: self.0.generation.load(Ordering::SeqCst),
            enqueued: Instant::now(),
            run: Box::new(move |target| match target {
                Target::Conn(conn) => once(conn),
                Target::Replace(_) => unreachable!("a telemetry job is never run as a replacement"),
            }),
            replay: Some(body),
            reply,
        };
        self.submit(job, rx)
    }

    /// Runs `f` with the readers stopped and the writer's connection in hand.
    /// Only operations that really replace the database file take this path; see
    /// [`Kind::Replace`].
    fn write_replace<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Exclusive<'_>) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let (reply, rx) = sync_channel(1);
        let job = Job {
            kind: Kind::Replace,
            generation: self.0.generation.load(Ordering::SeqCst),
            enqueued: Instant::now(),
            run: Box::new(move |target| match target {
                Target::Replace(ex) => Ok(Box::new(f(ex)?) as Payload),
                Target::Conn(_) => unreachable!("a replacement job is never run on a writer connection"),
            }),
            replay: None,
            reply,
        };
        self.submit(job, rx)
    }

    /// The shared cache of relationships the ingest path is guarded by.
    fn guard(&self) -> Arc<Mutex<Guard>> {
        // `Arc<Inner>` is already shared; this returns a second handle to the
        // same mutex so a job closure can carry it.
        self.0.guard_handle()
    }

    /// Stops accepting work, drains every accepted job, and returns only once
    /// the writer has stopped using the file.
    ///
    /// The custom `<db>.lock` is released last, after the writer, the prototype
    /// connection and every reader have been dropped; another hub can therefore
    /// open the same database the moment this returns, and not before. Draining
    /// is deterministic: a hung writer blocks shutdown for the process
    /// supervisor to kill rather than returning success with work unfinished.
    pub fn close(&self) -> Result<()> {
        // New reads and writes are refused from here on. Jobs already in the
        // channel are still owned by the writer and are drained below.
        self.0.closed.store(true, Ordering::SeqCst);
        let _ = self.0.sender.lock().unwrap_or_else(|e| e.into_inner()).take();
        let handle = self.0.writer.lock().unwrap_or_else(|e| e.into_inner()).take();
        let outcome = match handle {
            Some(handle) => handle.join().map_err(|_| anyhow!("database writer thread panicked")),
            None => Ok(()),
        };
        // Wait for every read already in flight, then close the remaining
        // handles. Taking the write side of the gate is what makes "readers are
        // no longer active" true when this returns; the lock is released only
        // after that.
        let _gate = self.0.gate.write().unwrap_or_else(|e| e.into_inner());
        *self.0.prototype.lock().unwrap_or_else(|e| e.into_inner()) = None;
        let pool = std::mem::replace(
            &mut *self.0.readers.write().unwrap_or_else(|e| e.into_inner()),
            Arc::new(ReaderPool::empty()),
        );
        drop(pool);
        let _ = self.0.lock.lock().unwrap_or_else(|e| e.into_inner()).take();
        outcome
    }

    /// Storage instrumentation with precise semantics.
    ///
    /// * `queued_ops_current` -- accepted and not yet answered.
    /// * `accepted_ops_total` -- handed to the writer queue successfully.
    /// * `committed_ops_total` -- accepted jobs whose commit succeeded. A batch
    ///   with N telemetry jobs contributes N, not one.
    /// * `refused_ops_total` -- accepted jobs that never ran because the
    ///   database was replaced or closed, or because the replacement barrier
    ///   drained them.
    /// * `failed_ops_total` -- accepted jobs that ran and then failed.
    /// * `completed_ops_total` -- all accepted jobs with a final outcome
    ///   (`committed + refused + failed`).
    /// * `transactions_total` -- successful commit units: one per successful
    ///   batch transaction or autocommit operation.
    /// * `batch_transactions_total` -- successful group commits.
    /// * `batch_ops_total` -- operations committed inside those group commits.
    /// * `max_batch_size` / `average_batch_size` -- observed group-commit size.
    /// * `queue_wait_us_*` -- submission-to-outcome wait over completed jobs.
    /// * `transaction_us_*` -- duration of successful commit units.
    pub fn queue_stats(&self) -> serde_json::Value {
        let load = |value: &AtomicU64| value.load(Ordering::Relaxed);
        let micros = |nanos: u64| nanos / 1_000;
        let completed = load(&self.0.completed);
        let transactions = load(&self.0.transactions);
        let batch_transactions = load(&self.0.batch_transactions);
        let average = |num: u64, den: u64| if den == 0 { 0.0 } else { num as f64 / den as f64 };
        serde_json::json!({
            "queued_ops_current": load(&self.0.queued),
            "accepted_ops_total": load(&self.0.accepted),
            "committed_ops_total": load(&self.0.committed),
            "refused_ops_total": load(&self.0.refused),
            "failed_ops_total": load(&self.0.failed),
            "completed_ops_total": completed,
            "submit_failed_ops_total": load(&self.0.submit_failed),
            "transactions_total": transactions,
            "batch_transactions_total": batch_transactions,
            "batch_ops_total": load(&self.0.batch_ops),
            "max_batch_size": load(&self.0.max_batch_size),
            "average_batch_size": average(load(&self.0.batch_ops), batch_transactions),
            "queue_wait_us_total": micros(load(&self.0.queue_wait_nanos)),
            "queue_wait_us_max": micros(load(&self.0.queue_wait_max_nanos)),
            "queue_wait_us_avg": average(micros(load(&self.0.queue_wait_nanos)), completed),
            "transaction_us_total": micros(load(&self.0.transaction_nanos)),
            "transaction_us_max": micros(load(&self.0.transaction_max_nanos)),
            "transaction_us_avg": average(micros(load(&self.0.transaction_nanos)), transactions),
            "queue_capacity": WRITER_QUEUE,
            "batch_capacity": batch_capacity(),
        })
    }

    pub fn engine_version(&self) -> String {
        ENGINE_VERSION.to_owned()
    }

    /// Folds the write-ahead log into the main file without replacing it or
    /// refusing queued telemetry.
    pub fn checkpoint(&self) -> Result<()> {
        self.write(Kind::Maintenance, checkpoint)
    }

    /// Runs one statement on the writer thread. Test-only: it exists so the tests
    /// can put a row into a state the public API has no reason to produce (a
    /// billing period that ended in 1999, a counter a reboot would have reset).
    /// No production path executes caller-supplied SQL, which is also why there
    /// is no route that reaches this.
    #[cfg(test)]
    pub(crate) fn exec(&self, sql: &str) -> Result<()> {
        let sql = sql.to_owned();
        let inner = self.0.clone();
        self.write(Kind::Solo, move |conn| {
            conn.execute_batch(&sql)?;
            let _ = inner.refresh_caches(conn);
            Ok(())
        })
    }

    /// Occupies every pooled reader connection until the returned sender is
    /// dropped, so a history scan started meanwhile parks inside the pool. For
    /// tests that need a scan to be provably still running.
    #[cfg(test)]
    pub(crate) fn hold_readers(&self) -> std::sync::mpsc::Sender<()> {
        let pool = self.0.readers.read().unwrap_or_else(|e| e.into_inner()).clone();
        let (release, wait) = std::sync::mpsc::channel::<()>();
        let (held, ready) = std::sync::mpsc::channel::<()>();
        std::thread::spawn(move || {
            let _guards: Vec<_> =
                pool.readers.iter().map(|r| r.conn.lock().unwrap_or_else(|e| e.into_inner())).collect();
            let _ = held.send(());
            let _ = wait.recv();
        });
        let _ = ready.recv();
        release
    }

    /// Occupies the writer thread until `release` is sent to or dropped, and
    /// says on `entered` when it has it. Test-only: it stands in for a
    /// compaction, which holds the writer for as long as the history is large.
    #[cfg(test)]
    pub(crate) fn hold_writer(
        &self,
        entered: std::sync::mpsc::Sender<()>,
        release: std::sync::mpsc::Receiver<()>,
    ) -> Result<()> {
        self.write(Kind::Solo, move |_| {
            let _ = entered.send(());
            let _ = release.recv();
            Ok(())
        })
    }

    /// The shared state, for the test that drives a failed file switch.
    #[cfg(test)]
    pub(crate) fn inner_handle(&self) -> Arc<Inner> {
        self.0.clone()
    }

    /// One scalar, read on a pooled connection. Test-only, like [`Db::exec`].
    #[cfg(test)]
    pub(crate) fn scalar(&self, sql: &str) -> Result<i64> {
        let sql = sql.to_owned();
        self.read(move |conn| Ok(conn.query_row(&sql, [], |r| r.get::<_, i64>(0))?))
    }
}

/// Waits for one job's reply.
fn await_reply<T: 'static>(rx: Receiver<Result<Payload>>) -> Result<T> {
    let payload = rx.recv().map_err(|_| anyhow!("数据库写入线程在答复前退出"))??;
    payload.downcast::<T>().map(|boxed| *boxed).map_err(|_| anyhow!("数据库答复类型不匹配"))
}

/// Hands out the next id for `name`, atomically and inside the caller's
/// transaction.
///
/// `UPDATE ... RETURNING` rather than `SELECT MAX(id) + 1`: two concurrent
/// callers cannot be handed the same id, and an id belonging to a deleted row is
/// never issued again. DuckDB has no `setval`, so a sequence could not be moved
/// past the ids a restore brought in -- this row can.
fn alloc_id(conn: &Connection, name: &str) -> Result<i64> {
    let id: Option<i64> = conn
        .prepare("UPDATE romi_id SET next = next + 1 WHERE name = ?1 RETURNING next - 1")?
        .query_row([name], |r| r.get(0))
        .optional()?;
    id.ok_or_else(|| anyhow!("identity source {name} is missing"))
}

/// Opens the engine with the limits a small self-hosted hub needs, and with the
/// extension machinery switched off.
///
/// `autoinstall_known_extensions` and `autoload_known_extensions` are disabled
/// because nothing here needs to fetch or load an extension at runtime: Parquet
/// is compiled in by the `parquet` feature of the crate. Left on, a query that
/// mentioned an extension would reach the network on its own.
///
/// `async_threads` is new in DuckDB 2.0: a second pool for asynchronous I/O
/// aimed at remote object storage, sized four times the host's cores by
/// default. On the Hub's local database file it was measured neither faster nor
/// slower, while 32 idle threads on an 8-core host add glibc malloc arenas and
/// stack overhead, so it is capped at two (never exceeding `threads`).
fn open_connection(path: &str, options: &Options, read_only: bool) -> Result<Connection> {
    let mut config = Config::default()
        .with("memory_limit", &options.memory_limit)?
        .with("threads", options.threads.to_string())?
        .with("async_threads", options.threads.min(2).to_string())?
        .with("temp_directory", &options.temp_directory)?
        .with("max_temp_directory_size", &options.max_temp_size)?
        .with("autoinstall_known_extensions", "false")?
        .with("autoload_known_extensions", "false")?
        .with("allow_community_extensions", "false")?
        .with("allow_unsigned_extensions", "false")?;
    if read_only {
        config = config.access_mode(duckdb::AccessMode::ReadOnly)?;
    }
    let conn = if path == ":memory:" || path.is_empty() {
        Connection::open_in_memory_with_flags(config)
    } else {
        Connection::open_with_flags(path, config)
    }
    .with_context(|| format!("opening the DuckDB database at {path}"))?;
    Ok(conn)
}

fn load_settings(conn: &Connection) -> Result<HashMap<String, String>> {
    let mut stmt = conn.prepare("SELECT key, value FROM setting")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    let mut out = HashMap::new();
    for row in rows {
        let (k, v) = row?;
        out.insert(k, v);
    }
    Ok(out)
}

fn load_sessions(conn: &Connection) -> Result<HashMap<String, i64>> {
    let mut stmt = conn.prepare("SELECT token_hash, expires_at FROM session")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
    let mut out = HashMap::new();
    for row in rows {
        let (hash, exp) = row?;
        out.insert(hash, exp);
    }
    Ok(out)
}

/// Folds the write-ahead log into the main file. DuckDB documents `CHECKPOINT` as
/// the statement that reclaims space after deletions; it is also what keeps the
/// WAL from growing across a long run.
pub(crate) fn checkpoint(conn: &Connection) -> Result<()> {
    conn.execute_batch("CHECKPOINT").context("checkpointing the duckdb database")?;
    Ok(())
}

impl std::fmt::Debug for Db {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Db").field("path", &self.0.path).field("engine", &ENGINE_VERSION).finish()
    }
}
