//! The writer thread: group commit, per-job replay and file replacement.

use std::sync::atomic::Ordering;
use std::sync::mpsc::{Receiver, TryRecvError};
#[cfg(test)]
use std::time::Duration;
use std::time::Instant;

use anyhow::{anyhow, Result};
use duckdb::Connection;
use tracing::{error, warn};

#[cfg(test)]
use super::tests;
use super::{
    batch_capacity, checkpoint, BatchSlot, Exclusive, Inner, Job, Kind, Payload, Replay, Reply, Target,
    SUPERSEDED,
};

/// Ends the writer thread's loop: the queue is empty and no sender is left.
pub(super) fn writer_loop(
    mut conn: Option<Connection>,
    inner: std::sync::Weak<Inner>,
    queue: Receiver<Job>,
    done: std::sync::mpsc::Sender<()>,
) {
    // Cleared however this thread ends. A job that panics unwinds past the end
    // of the loop, and a writer still marked alive keeps `/healthz` answering ok
    // for a hub that can no longer store anything.
    struct Stopped(std::sync::Weak<Inner>);
    impl Drop for Stopped {
        fn drop(&mut self) {
            if let Some(inner) = self.0.upgrade() {
                inner.writer_alive.store(false, Ordering::SeqCst);
            }
        }
    }
    let stopped = Stopped(inner.clone());

    let mut deferred: Option<Job> = None;
    loop {
        let first = match deferred.take() {
            Some(job) => job,
            None => match queue.recv() {
                Ok(job) => job,
                // Every sender is gone and the queue is drained: nothing accepted
                // is left uncommitted.
                Err(_) => break,
            },
        };
        // Held for the duration of one job or batch. It cannot fail while work is
        // pending -- the caller waiting for the reply owns a `Db` -- so this only
        // ends the loop once the last handle is gone.
        let Some(inner) = inner.upgrade() else { break };
        match first.kind {
            Kind::Batch => {
                // Test-only: hold the first batch job long enough for callers to
                // queue behind it, so a deterministic group commit can be
                // observed without adding production latency.
                #[cfg(test)]
                {
                    let hold = tests::TEST_BATCH_HOLD_NANOS.load(Ordering::Relaxed);
                    if hold > 0 {
                        std::thread::sleep(Duration::from_nanos(hold));
                    }
                }
                let mut batch = vec![first];
                while batch.len() < batch_capacity() {
                    match queue.try_recv() {
                        Ok(job) if job.kind == Kind::Batch => batch.push(job),
                        Ok(job) => {
                            deferred = Some(job);
                            break;
                        }
                        Err(TryRecvError::Empty) | Err(TryRecvError::Disconnected) => break,
                    }
                }
                run_batch(&mut conn, &inner, batch);
            }
            Kind::Solo | Kind::Maintenance => run_one(&conn, &inner, first),
            Kind::Replace => run_replace(&mut conn, &inner, &queue, first),
            Kind::Reopen => run_reopen(&mut conn, &inner, first),
        }
        drop(inner);
    }
    if let Some(conn) = conn.as_ref() {
        // Folds the WAL into the main file so the next start does not have to
        // replay it. Best effort: the data is already committed.
        if let Err(e) = checkpoint(conn) {
            warn!("final checkpoint failed: {e:#}");
        }
    }
    // Drop the connection before announcing completion: a waiter must not be
    // told the writer is done while it still has the database file open.
    drop(conn);
    drop(stopped);
    let _ = done.send(());
}

/// The final outcome of one accepted operation, for the queue counters.
#[derive(Clone, Copy)]
enum Status {
    Committed,
    Refused,
    Failed,
}

/// Sends one job's answer, after recording its counters. The counters are
/// updated before the reply so a caller that sees its result also sees the
/// matching committed totals.
fn resolve(inner: &Inner, reply: &Reply, enqueued: Instant, outcome: Result<Payload>, status: Status) {
    let wait = u64::try_from(enqueued.elapsed().as_nanos()).unwrap_or(u64::MAX);
    inner.queue_wait_nanos.fetch_add(wait, Ordering::Relaxed);
    inner.queue_wait_max_nanos.fetch_max(wait, Ordering::Relaxed);
    inner.queued.fetch_sub(1, Ordering::Relaxed);
    inner.completed.fetch_add(1, Ordering::Relaxed);
    match status {
        Status::Committed => inner.committed.fetch_add(1, Ordering::Relaxed),
        Status::Refused => inner.refused.fetch_add(1, Ordering::Relaxed),
        Status::Failed => inner.failed.fetch_add(1, Ordering::Relaxed),
    };
    let _ = reply.send(outcome);
}

/// Records one successful transaction's wall-clock duration.
fn record_transaction(inner: &Inner, started: Instant) {
    let nanos = u64::try_from(started.elapsed().as_nanos()).unwrap_or(u64::MAX);
    inner.transaction_nanos.fetch_add(nanos, Ordering::Relaxed);
    inner.transaction_max_nanos.fetch_max(nanos, Ordering::Relaxed);
}

/// One transaction for the whole batch, then one reply per job.
///
/// The replies go out only after `COMMIT` returns: a caller that was told its
/// write succeeded has a committed row behind it.
///
/// DuckDB has no savepoints, so one failing job poisons the whole transaction.
/// Rather than fail every job it carried -- up to [`super::BATCH_OPS`] writes from other
/// nodes, whose minute rows and probe results the agents do not re-send -- the
/// batch is rolled back and each job is replayed in its own transaction; only the
/// job at fault fails. A failed `COMMIT` is different: nothing singles out one
/// job, so every job it carried is told so.
fn run_batch(conn: &mut Option<Connection>, inner: &Inner, jobs: Vec<Job>) {
    let generation = inner.generation.load(Ordering::SeqCst);
    let mut live = Vec::with_capacity(jobs.len());
    for job in jobs {
        if job.generation != generation {
            resolve(inner, &job.reply, job.enqueued, Err(anyhow!(SUPERSEDED)), Status::Refused);
        } else {
            live.push(job);
        }
    }
    if live.is_empty() {
        return;
    }
    let Some(conn) = conn.as_mut() else {
        for job in live {
            resolve(inner, &job.reply, job.enqueued, Err(anyhow!("数据库已关闭")), Status::Refused);
        }
        return;
    };
    let started = Instant::now();
    let tx = match conn.transaction() {
        Ok(tx) => tx,
        Err(e) => {
            let reason = format!("could not open a transaction: {e:#}");
            for job in live {
                resolve(inner, &job.reply, job.enqueued, Err(anyhow!("{reason}")), Status::Failed);
            }
            return;
        }
    };
    // `None` means the job never ran because an earlier job in the batch failed.
    let mut results: Vec<BatchSlot> = Vec::with_capacity(live.len());
    let mut failure: Option<String> = None;
    for job in live {
        if failure.is_some() {
            // The transaction is already poisoned; a statement run after the
            // failure could only produce a misleading second error.
            results.push((job.enqueued, job.reply, job.replay, None));
            continue;
        }
        match (job.run)(Target::Conn(&tx)) {
            Ok(payload) => results.push((job.enqueued, job.reply, job.replay, Some(Ok(payload)))),
            Err(e) => {
                let reason = format!("{e:#}");
                failure = Some(reason.clone());
                results.push((job.enqueued, job.reply, job.replay, Some(Err(anyhow!(reason)))));
            }
        }
    }
    if let Some(reason) = failure {
        let _ = tx.rollback();
        inner.reload_guard();
        warn!(
            "a telemetry batch rolled back ({reason}); replaying its {} operation(s) one at a time",
            results.len()
        );
        for (enqueued, reply, replay, _) in results {
            match replay {
                Some(body) => run_alone(conn, inner, enqueued, &reply, &body),
                None => resolve(inner, &reply, enqueued, Err(anyhow!("{reason}")), Status::Failed),
            }
        }
        return;
    }
    match tx.commit() {
        Ok(()) => {
            let count = results.len() as u64;
            record_transaction(inner, started);
            inner.transactions.fetch_add(1, Ordering::Relaxed);
            inner.batch_transactions.fetch_add(1, Ordering::Relaxed);
            inner.batch_ops.fetch_add(count, Ordering::Relaxed);
            inner.max_batch_size.fetch_max(count, Ordering::Relaxed);
            for (enqueued, reply, _, outcome) in results {
                match outcome {
                    Some(outcome) => resolve(inner, &reply, enqueued, outcome, Status::Committed),
                    // Unreachable while the failure branch above owns every
                    // half-executed batch; treating it as refused is still the
                    // honest accounting if that invariant ever breaks.
                    None => resolve(inner, &reply, enqueued, Err(anyhow!("这一批没有执行")), Status::Refused),
                }
            }
        }
        Err(e) => {
            let reason = format!("commit failed: {e:#}");
            error!("{reason}");
            inner.reload_guard();
            for (enqueued, reply, _, _) in results {
                resolve(inner, &reply, enqueued, Err(anyhow!("{reason}")), Status::Failed);
            }
        }
    }
}

/// One telemetry job from a rolled-back batch, replayed in its own transaction.
fn run_alone(conn: &mut Connection, inner: &Inner, enqueued: Instant, reply: &Reply, body: &Replay) {
    let started = Instant::now();
    let outcome = conn.transaction().map_err(anyhow::Error::from).and_then(|tx| {
        let payload = body(&tx)?;
        tx.commit()?;
        Ok(payload)
    });
    match outcome {
        Ok(payload) => {
            record_transaction(inner, started);
            inner.transactions.fetch_add(1, Ordering::Relaxed);
            resolve(inner, reply, enqueued, Ok(payload), Status::Committed);
        }
        Err(e) => {
            inner.reload_guard();
            error!("a telemetry write failed on its own and was not stored: {e:#}");
            resolve(inner, reply, enqueued, Err(e), Status::Failed);
        }
    }
}

fn run_one(conn: &Option<Connection>, inner: &Inner, job: Job) {
    let Job { generation, enqueued, run, reply, .. } = job;
    let started = Instant::now();
    if generation != inner.generation.load(Ordering::SeqCst) {
        resolve(inner, &reply, enqueued, Err(anyhow!(SUPERSEDED)), Status::Refused);
        return;
    }
    let Some(conn) = conn.as_ref() else {
        resolve(inner, &reply, enqueued, Err(anyhow!("数据库已关闭")), Status::Refused);
        return;
    };
    match run(Target::Conn(conn)) {
        Ok(payload) => {
            record_transaction(inner, started);
            inner.transactions.fetch_add(1, Ordering::Relaxed);
            resolve(inner, &reply, enqueued, Ok(payload), Status::Committed);
        }
        Err(e) => {
            inner.reload_guard();
            resolve(inner, &reply, enqueued, Err(e), Status::Failed);
        }
    }
}

/// An operation that replaces the database file, with everything already queued
/// refused.
///
/// The drain is what keeps a write that was accepted before the switch from
/// landing in the database that replaced it. The generation check is the
/// backstop for the operation itself: a replacement queued behind another one
/// carries the old generation and is refused rather than replacing the
/// replacement. Nothing straddles the switch.
///
/// The readers are *not* stopped here. Building a restore's staging database or
/// copying the live one into a compacted file takes as long as the operator's
/// history is large, and excluding readers for that whole window would stall
/// every login, agent handshake and page load behind it. Only the file swap
/// itself needs them out, so [`super::backup::activate`] takes the barrier around that
/// alone -- a rename and a reopen -- and the work before it runs against a
/// database that is still fully readable.
fn run_replace(conn: &mut Option<Connection>, inner: &Inner, queue: &Receiver<Job>, job: Job) {
    let Job { generation, enqueued, run, reply, .. } = job;
    if generation != inner.generation.load(Ordering::SeqCst) {
        resolve(inner, &reply, enqueued, Err(anyhow!(SUPERSEDED)), Status::Refused);
        return;
    }
    let mut refused = 0u64;
    while let Ok(pending) = queue.try_recv() {
        resolve(inner, &pending.reply, pending.enqueued, Err(anyhow!(SUPERSEDED)), Status::Refused);
        refused += 1;
    }
    if refused > 0 {
        warn!("{refused} queued write(s) were refused because the database is being replaced");
    }
    let started = Instant::now();
    let mut ex = Exclusive { conn };
    let outcome = run(Target::Replace(&mut ex));
    // Whatever the database now contains, the relationship cache describes the
    // one it replaced.
    inner.reload_guard();
    inner.generation.fetch_add(1, Ordering::SeqCst);
    match outcome {
        Ok(payload) => {
            record_transaction(inner, started);
            inner.transactions.fetch_add(1, Ordering::Relaxed);
            resolve(inner, &reply, enqueued, Ok(payload), Status::Committed);
        }
        Err(e) => resolve(inner, &reply, enqueued, Err(e), Status::Failed),
    }
}

/// An operation that closes the database file and opens it again.
///
/// It has the writer's connection to itself, as a replacement does, but the
/// database it leaves is the one it found: nothing queued is refused and the
/// generation is not advanced.
fn run_reopen(conn: &mut Option<Connection>, inner: &Inner, job: Job) {
    let Job { generation, enqueued, run, reply, .. } = job;
    if generation != inner.generation.load(Ordering::SeqCst) {
        resolve(inner, &reply, enqueued, Err(anyhow!(SUPERSEDED)), Status::Refused);
        return;
    }
    let started = Instant::now();
    let mut ex = Exclusive { conn };
    match run(Target::Replace(&mut ex)) {
        Ok(payload) => {
            record_transaction(inner, started);
            inner.transactions.fetch_add(1, Ordering::Relaxed);
            resolve(inner, &reply, enqueued, Ok(payload), Status::Committed);
        }
        Err(e) => {
            inner.reload_guard();
            resolve(inner, &reply, enqueued, Err(e), Status::Failed);
        }
    }
}
