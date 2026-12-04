//! Probe task definitions and their node assignments.

use std::collections::HashSet;

use anyhow::Result;
use duckdb::{params, OptionalExt};

use super::{alloc_id, Db, Kind, PingTask};

impl Db {
    // ---- ping ----

    pub fn ping_tasks(&self) -> Result<Vec<PingTask>> {
        self.read_short(|conn| {
            let mut stmt = conn.prepare("SELECT id, name, target, interval FROM ping_task ORDER BY id")?;
            let mut tasks: Vec<PingTask> = stmt
                .query_map([], |r| {
                    Ok(PingTask {
                        id: r.get(0)?,
                        name: r.get(1)?,
                        target: r.get(2)?,
                        interval: r.get(3)?,
                        nodes: Vec::new(),
                    })
                })?
                .collect::<duckdb::Result<Vec<_>>>()?;
            drop(stmt);
            let mut stmt = conn.prepare("SELECT node_id FROM ping_node WHERE task_id=?1")?;
            for task in &mut tasks {
                task.nodes = stmt.query_map([task.id], |r| r.get(0))?.collect::<duckdb::Result<Vec<_>>>()?;
            }
            Ok(tasks)
        })
    }

    /// The assignments are replaced wholesale, so they run in one transaction:
    /// failing between the delete and the inserts would unassign every node from
    /// a probe the panel still lists them under.
    ///
    /// Every relationship the old foreign keys expressed is checked here instead,
    /// inside the same transaction: the node must exist, the assignment must not
    /// be repeated, and no node may end up over the agent's probe ceiling. Each
    /// refusal rolls the whole edit back, so a rejected task leaves no partial
    /// assignment behind.
    pub fn save_ping_task(&self, t: &PingTask) -> Result<i64> {
        let t = t.clone();
        let limit = Self::MAX_PROBES_PER_NODE;
        let guard = self.guard();
        self.write(Kind::Solo, move |conn| {
            let tx = conn.unchecked_transaction()?;
            let id = if t.id > 0 {
                if tx.execute(
                    "UPDATE ping_task SET name=?2, target=?3, interval=?4 WHERE id=?1",
                    params![t.id, t.name, t.target, t.interval],
                )? != 1
                {
                    anyhow::bail!("探测任务 {} 不存在", t.id);
                }
                t.id
            } else {
                let id = alloc_id(&tx, "ping_task")?;
                tx.execute(
                    "INSERT INTO ping_task (id, name, target, interval) VALUES (?1,?2,?3,?4)",
                    params![id, t.name, t.target, t.interval],
                )?;
                id
            };
            tx.execute("DELETE FROM ping_node WHERE task_id=?1", [id])?;
            let mut seen = HashSet::new();
            for node in &t.nodes {
                if !seen.insert(*node) {
                    anyhow::bail!("节点 {node} 被重复分配");
                }
                // The application-level replacement for the foreign key DuckDB
                // cannot cascade: naming the node turns a missing parent into
                // something the panel can show.
                if tx.query_row("SELECT COUNT(*) FROM node WHERE id=?1", [node], |r| r.get::<_, i64>(0))? == 0
                {
                    anyhow::bail!("节点 {node} 不存在");
                }
                tx.execute("INSERT INTO ping_node (task_id, node_id) VALUES (?1,?2)", params![id, node])?;
            }
            // Queried from the table after the rows are in rather than counted
            // from the request: an update replaces this task's own assignments,
            // so arithmetic on the way in would have to subtract them again.
            let crowded: Option<i64> = tx
                .query_row(
                    "SELECT node_id FROM ping_node GROUP BY node_id HAVING COUNT(*) > ?1 LIMIT 1",
                    [limit],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(node) = crowded {
                anyhow::bail!(
                    "节点 {node} 会被分配超过 {limit} 个探测任务，agent 最多只跑这么多，多出来的会被静默丢掉"
                );
            }
            tx.commit()?;
            let mut known = guard.lock().unwrap_or_else(|e| e.into_inner());
            // Only the assignments are replaced. The newest stamps stay: this
            // task's results are still in `ping_record`, and a forgotten stamp
            // would let the next result for the same second skip the delete
            // before its insert and fail on the key.
            known.assignments.retain(|(_, task)| *task != id);
            for node in &t.nodes {
                known.assignments.insert((*node, id));
            }
            Ok(id)
        })
    }

    /// Deletes a probe and the results filed under it, in one transaction.
    ///
    /// The sweep is what keeps a late result from being inherited: a new probe now
    /// receives a fresh id from the allocator rather than reusing the deleted one,
    /// and `insert_ping` refuses any result whose assignment is gone.
    pub fn delete_ping_task(&self, id: i64) -> Result<()> {
        let guard = self.guard();
        self.write(Kind::Solo, move |conn| {
            let tx = conn.unchecked_transaction()?;
            tx.execute("DELETE FROM ping_record WHERE task_id = ?1", [id])?;
            tx.execute("DELETE FROM ping_hour WHERE task_id = ?1", [id])?;
            tx.execute("DELETE FROM ping_node WHERE task_id = ?1", [id])?;
            tx.execute("DELETE FROM ping_task WHERE id=?1", [id])?;
            tx.commit()?;
            guard.lock().unwrap_or_else(|e| e.into_inner()).forget_task(id);
            Ok(())
        })
    }

    /// The task list pushed to one agent.
    ///
    /// Ordered, because the agent keeps the first
    /// [`Self::MAX_PROBES_PER_NODE`] as its backstop against a hub requesting
    /// hundreds. Unordered, a list at that boundary could yield a different
    /// subset on each push, restarting half the timers each time.
    pub fn ping_tasks_for(&self, node_id: i64) -> Result<Vec<serde_json::Value>> {
        self.read_short(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT t.id, t.target, t.interval FROM ping_task t
                 JOIN ping_node n ON n.task_id = t.id WHERE n.node_id = ?1 ORDER BY t.id",
            )?;
            let rows = stmt.query_map([node_id], |r| {
                Ok(serde_json::json!({
                    "id": r.get::<_, i64>(0)?, "target": r.get::<_, String>(1)?,
                    "interval": r.get::<_, i64>(2)?
                }))
            })?;
            Ok(rows.collect::<duckdb::Result<Vec<_>>>()?)
        })
    }

    /// Probe names keyed by id, for labelling one node's latency chart. Names
    /// only: targets and node assignments remain behind `Admin`, and only probes
    /// assigned to that node are named.
    ///
    /// The second map is how often each runs, in seconds. A chart needs it to
    /// tell a probe that was not due from one that did not report: the rows say
    /// when results arrived, not when they were expected.
    pub fn ping_task_names(&self, node_id: i64) -> Result<(serde_json::Value, serde_json::Value)> {
        self.read_short(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT id, name, interval FROM ping_task WHERE id IN (SELECT task_id FROM ping_node WHERE node_id=?1) ORDER BY id",
            )?;
            let rows = stmt.query_map([node_id], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?))
            })?;
            let (mut names, mut intervals) = (serde_json::Map::new(), serde_json::Map::new());
            for row in rows {
                let (id, name, interval) = row?;
                names.insert(id.to_string(), serde_json::json!(name));
                intervals.insert(id.to_string(), serde_json::json!(interval));
            }
            Ok((serde_json::Value::Object(names), serde_json::Value::Object(intervals)))
        })
    }
}
