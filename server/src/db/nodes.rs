//! Node rows: creation, configuration, ordering, deletion, tokens and reported facts.

use std::collections::{HashMap, HashSet};

use anyhow::{anyhow, Result};
use duckdb::{params, OptionalExt};
use tracing::{info, warn};

use crate::clock::{self, Date};

use super::traffic::rebase_period;
use super::{
    alloc_id, backup, Db, Kind, Node, NodePatch, RegistrationWindow, REGISTRATION_CLOSED, REGISTRATION_FULL,
};

impl Db {
    // ---- nodes ----

    pub fn nodes(&self) -> Result<Vec<Node>> {
        self.read_short(|conn| {
            let mut stmt = conn.prepare(&format!("SELECT {NODE_COLUMNS} FROM node ORDER BY sort, id"))?;
            let rows = stmt.query_map([], |r| Ok(row_to_node(r)))?;
            Ok(rows.collect::<duckdb::Result<Vec<_>>>()?)
        })
    }

    pub fn node(&self, id: i64) -> Result<Option<Node>> {
        self.read_short(|conn| {
            Ok(conn
                .prepare(&format!("SELECT {NODE_COLUMNS} FROM node WHERE id = ?1"))?
                .query_row([id], |r| Ok(row_to_node(r)))
                .optional()?)
        })
    }

    /// Creates a node and returns its id.
    ///
    /// Both rows or neither: `accumulate` reads the `traffic` row on every
    /// report, so a node lacking one cannot report. The id comes from the
    /// monotonic allocator, so an id freed by a deletion is never handed out
    /// again; `delete_node` also sweeps the old rows, so a later node cannot
    /// inherit a removed machine's history either way.
    pub fn create_node(&self, n: &Node, token: &str) -> Result<i64> {
        self.create_node_within(n, token, None)
    }

    /// Creates a node under a registration window, refusing when the window is
    /// no longer the open one or has already registered its budget of nodes.
    ///
    /// Both checks run inside the insert's own transaction because that is the
    /// only place they are atomic with it. Checked beforehand on a read
    /// connection, a hundred scripts starting together each saw a count below
    /// the ceiling and every one of them inserted, and a key accepted a moment
    /// before the window was closed still created its node.
    pub fn create_node_within(
        &self,
        n: &Node,
        token: &str,
        window: Option<RegistrationWindow>,
    ) -> Result<i64> {
        let n = n.clone();
        let token = token.to_owned();
        let guard = self.guard();
        self.write(Kind::Solo, move |conn| {
            let tx = conn.unchecked_transaction()?;
            if let Some(window) = &window {
                let held = |key: &str| -> Result<Option<String>> {
                    Ok(tx.query_row("SELECT value FROM setting WHERE key = ?1", [key], |r| r.get(0)).optional()?)
                };
                anyhow::ensure!(
                    held("register_key")?.as_deref() == Some(window.key.as_str())
                        && held("register_until")? == Some(window.until.to_string())
                        && clock::now() < window.until,
                    "{REGISTRATION_CLOSED}"
                );
                let made: i64 = tx
                    .prepare("SELECT COUNT(*) FROM node WHERE created_at >= ?1")?
                    .query_row([window.since], |r| r.get(0))?;
                anyhow::ensure!(made < window.limit, "{REGISTRATION_FULL}");
            }
            let id = alloc_id(&tx, "node")?;
            // A new node belongs at the end. The caller sends sort 0, which would
            // tie with whatever the last reorder placed first.
            tx.execute(
                "INSERT INTO node (id, name, token_hash, sort, public, price, currency, billing_cycle,
                                   expires_at, expiry_anchor, remark, traffic_limit, traffic_mode,
                                   traffic_reset_day, notify, created_at)
                 VALUES (?1,?2,?3,(SELECT COALESCE(MAX(sort),-1)+1 FROM node),?4,?5,?6,?7,?8,?8,?9,?10,?11,?12,false,?13)",
                params![
                    id,
                    n.name,
                    crate::auth::sha256(&token),
                    n.public,
                    n.price,
                    n.currency,
                    n.billing_cycle,
                    n.expires_at,
                    n.remark,
                    n.traffic_limit,
                    n.traffic_mode,
                    n.traffic_reset_day as i64,
                    clock::now()
                ],
            )?;
            tx.execute("INSERT INTO traffic (node_id) VALUES (?1)", [id])?;
            tx.execute("UPDATE node SET priority=?2,bandwidth_up=?3,bandwidth_down=?4,has_ipv4=?5,has_ipv6=?6,traffic_unit=?7 WHERE id=?1",params![id,n.priority,n.bandwidth_up,n.bandwidth_down,n.has_ipv4,n.has_ipv6,if n.traffic_unit=="TB" {"TB"} else {"GB"}])?;
            tx.commit()?;
            guard.lock().unwrap_or_else(|e| e.into_inner()).nodes.insert(id);
            Ok(id)
        })
    }

    /// Persists every valid report time so reconnect grace retains second precision.
    pub fn touch_seen(&self, id: i64, ts: i64) -> Result<()> {
        self.write_batch(move |conn| {
            conn.prepare("UPDATE node SET online_since=CASE WHEN online_since=0 OR ?2-last_seen > COALESCE((SELECT TRY_CAST(value AS BIGINT)*60 FROM setting WHERE key='online_grace_minutes'),300) THEN ?2 ELSE online_since END, last_seen=GREATEST(last_seen,?2) WHERE id=?1")?.execute(params![id, ts])?;
            Ok(())
        })
    }

    /// Whether a node with this id existed. The row count is the answer rather
    /// than a lookup beforehand, which a concurrent delete could overtake.
    pub fn update_node(&self, id: i64, n: &NodePatch) -> Result<bool> {
        self.update_node_on(id, n, Date::today())
    }

    /// [`Db::update_node`] as of `today`, the date a changed reset day moves the
    /// current period on from.
    pub(super) fn update_node_on(&self, id: i64, n: &NodePatch, today: Date) -> Result<bool> {
        // `expires_at` is a triple, not an option: omitted leaves the column
        // alone, an explicit null clears it. The flag is what carries the
        // difference into SQL.
        let traffic_unit = n.traffic_unit.clone();
        let (priority, up, down, ipv4, ipv6) =
            (n.priority, n.bandwidth_up, n.bandwidth_down, n.has_ipv4, n.has_ipv6);
        let (set_expiry, expiry) = (n.expires_at.is_some(), n.expires_at.clone().flatten());
        let (name, sort, public, price) = (n.name.clone(), n.sort, n.public, n.price);
        let (currency, cycle, remark) = (n.currency.clone(), n.billing_cycle.clone(), n.remark.clone());
        let (limit, mode, day, notify) =
            (n.traffic_limit, n.traffic_mode.clone(), n.traffic_reset_day, n.notify);
        self.write(Kind::Solo, move |conn| {
            // One transaction with the period's recount, so a report cannot fold
            // bytes into the old period between the two.
            let tx = conn.unchecked_transaction()?;
            let before: Option<i64> = tx
                .query_row("SELECT traffic_reset_day FROM node WHERE id=?1", [id], |r| r.get(0))
                .optional()?;
            let changed = tx.prepare(
                "UPDATE node SET name=COALESCE(?2,name), sort=COALESCE(?3,sort), public=COALESCE(?4,public),
                                 price=COALESCE(?5,price), currency=COALESCE(?6,currency),
                                 billing_cycle=COALESCE(?7,billing_cycle),
                                 expires_at=CASE WHEN ?8 THEN ?9 ELSE expires_at END,
                                 expiry_anchor=CASE WHEN ?8 AND ?9 IS DISTINCT FROM expires_at THEN ?9
                                                    ELSE expiry_anchor END,
                                 remark=COALESCE(?10,remark), traffic_limit=COALESCE(?11,traffic_limit),
                                 traffic_mode=COALESCE(?12,traffic_mode),
                                 traffic_reset_day=COALESCE(?13,traffic_reset_day),
                                 notify=COALESCE(?14,notify), priority=COALESCE(?15,priority), bandwidth_up=COALESCE(?16,bandwidth_up), bandwidth_down=COALESCE(?17,bandwidth_down), has_ipv4=COALESCE(?18,has_ipv4), has_ipv6=COALESCE(?19,has_ipv6), traffic_unit=COALESCE(?20,traffic_unit)
                 WHERE id=?1",
            )?
            .execute(params![
                id,
                name,
                sort,
                public,
                price,
                currency,
                cycle,
                set_expiry,
                expiry,
                remark,
                limit,
                mode,
                day.map(|d| d as i64),
                notify, priority, up, down, ipv4, ipv6, traffic_unit
            ])?;
            if let (Some(before), Some(after)) = (before, day) {
                rebase_period(&tx, id, before, after as i64, today)?;
            }
            tx.commit()?;
            Ok(changed == 1)
        })
    }

    /// Each node's expiry anchor, for the nodes that have one. See
    /// `expiry_anchor` in the schema.
    pub fn expiry_anchors(&self) -> Result<HashMap<i64, String>> {
        self.read_short(|conn| {
            let mut stmt =
                conn.prepare("SELECT id, expiry_anchor FROM node WHERE expiry_anchor IS NOT NULL")?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
            Ok(rows.collect::<duckdb::Result<HashMap<_, _>>>()?)
        })
    }

    /// Moves an expiry date forward on renewal, from the anchor the new date was
    /// counted from. Whether the node was still at `from`: a date an
    /// administrator changed since it was read is theirs, and stays.
    pub fn roll_expiry(&self, id: i64, from: &str, to: &str, anchor: &str) -> Result<bool> {
        let (from, to, anchor) = (from.to_owned(), to.to_owned(), anchor.to_owned());
        self.write(Kind::Solo, move |conn| {
            let changed = conn.execute(
                "UPDATE node SET expires_at=?3, expiry_anchor=?4 WHERE id=?1 AND expires_at=?2",
                params![id, from, to, anchor],
            )?;
            Ok(changed == 1)
        })
    }

    pub fn set_down_since(&self, id: i64, ts: i64) -> Result<()> {
        self.write(Kind::Solo, move |conn| {
            conn.execute("UPDATE node SET down_since=?2 WHERE id=?1", params![id, ts])?;
            Ok(())
        })
    }

    pub fn reorder_nodes(&self, ids: &[i64]) -> Result<()> {
        let unique: HashSet<_> = ids.iter().collect();
        if unique.len() != ids.len() {
            anyhow::bail!("node order contains duplicates");
        }
        let ids = ids.to_vec();
        self.write(Kind::Solo, move |conn| {
            let tx = conn.unchecked_transaction()?;
            let count: i64 = tx.query_row("SELECT COUNT(*) FROM node", [], |r| r.get(0))?;
            if count as usize != ids.len() {
                anyhow::bail!("node order must include every node");
            }
            for (sort, id) in ids.iter().enumerate() {
                if tx.execute(
                    "UPDATE node SET sort=?2, priority=?3 WHERE id=?1",
                    params![id, sort as i64, ids.len() as i64 - sort as i64],
                )? != 1
                {
                    anyhow::bail!("node order contains an unknown node");
                }
            }
            tx.commit()?;
            Ok(())
        })
    }

    /// Deletes a node and every row that belongs to it, in one transaction.
    ///
    /// DuckDB has no `ON DELETE CASCADE` -- its parser rejects the clause and its
    /// foreign-key check does not observe child deletes made earlier in the same
    /// transaction -- so the cascade is written out here instead of being
    /// declared. The order matters: the child rows go first, and the whole thing
    /// is one transaction, so a failure leaves the node intact rather than
    /// half-deleted.
    ///
    /// `ping_record` and `metric` are keyed by `node_id`, and a fresh node now
    /// receives a **new** id from the allocator rather than reusing the deleted
    /// one, so the sweep is what keeps a removed machine's history from being
    /// inherited even before the rows are considered.
    pub fn delete_node(&self, id: i64) -> Result<()> {
        let guard = self.guard();
        let configured = self.0.options.memory_limit.clone();
        let stuck = self.write(Kind::Solo, move |conn| {
            // Removing a node's keys loads the history indexes; on a large
            // history that needs more than the service ceiling. Sized first and
            // refused while nothing has changed. See `history_memory_limit`.
            let rows = backup::indexed_history_rows(conn)?;
            let limit =
                backup::history_memory_limit(&configured, rows, backup::host_memory(), |needed, cap| {
                    anyhow!(
                        "删除这个节点需要约 {needed} MiB 内存，但本机可用预算约 {cap} MiB；节点未删除。\
                     请提高 --db-memory，或缩短保留期并维护后再删除"
                    )
                })?;
            if let Some(limit) = &limit {
                conn.execute_batch(&format!("SET memory_limit='{limit}'"))?;
            }
            // One transaction: the node and all of its rows go together or not at all.
            let deleted = (|| -> Result<()> {
                let tx = conn.unchecked_transaction()?;
                tx.execute("DELETE FROM ping_record WHERE node_id = ?1", [id])?;
                tx.execute("DELETE FROM ping_hour WHERE node_id = ?1", [id])?;
                tx.execute("DELETE FROM metric WHERE node_id = ?1", [id])?;
                tx.execute("DELETE FROM metric_hour WHERE node_id = ?1", [id])?;
                tx.execute("DELETE FROM traffic WHERE node_id = ?1", [id])?;
                tx.execute("DELETE FROM ping_node WHERE node_id = ?1", [id])?;
                tx.execute("DELETE FROM node WHERE id = ?1", [id])?;
                tx.commit()?;
                Ok(())
            })();
            // The indexes the delete loaded stay resident, so lowering the
            // ceiling again can fail. Reported rather than left: see below.
            let stuck = limit.is_some()
                && (conn.execute_batch(&format!("SET memory_limit='{configured}'")).is_err()
                    || backup::TEST_LIMIT_STUCK.load(std::sync::atomic::Ordering::Relaxed));
            deleted?;
            guard.lock().unwrap_or_else(|e| e.into_inner()).forget_node(id);
            Ok(stuck)
        })?;
        // The node is gone whatever happens next. What remains is a ceiling
        // above the configured one and the memory under it, and the engine
        // gives neither back while it is open.
        if stuck && !self.0.path.is_empty() {
            let inner = self.0.clone();
            match self.write_reopen(move |ex| backup::recycle(ex, &inner)) {
                Ok(()) => info!("database reopened to return the memory a node deletion used"),
                Err(e) => warn!("memory_limit stays raised until the Hub restarts: {e:#}"),
            }
        } else if stuck {
            warn!("memory_limit stays raised until the Hub restarts");
        }
        Ok(())
    }

    /// Replaces a node's token, which immediately locks out the old one.
    pub fn reset_token(&self, id: i64, token: &str) -> Result<()> {
        let hash = crate::auth::sha256(token);
        self.write(Kind::Solo, move |conn| {
            conn.execute("UPDATE node SET token_hash=?2 WHERE id=?1", params![id, hash])?;
            Ok(())
        })
    }

    pub fn node_by_token(&self, token: &str) -> Result<Option<i64>> {
        let hash = crate::auth::sha256(token);
        self.read_short(move |conn| {
            Ok(conn
                .prepare("SELECT id FROM node WHERE token_hash = ?1")?
                .query_row([hash], |r| r.get::<_, i64>(0))
                .optional()?)
        })
    }

    /// Stores the slow-changing facts an agent sends on connect, and reports
    /// whether the node still requires a country lookup.
    ///
    /// A new address invalidates the previous country, so the two move together in
    /// one statement: `SET` reads the row as it was, so the comparison is against
    /// the stored address rather than the one being written.
    pub fn save_facts(&self, id: i64, f: &serde_json::Value, ip: &str) -> Result<bool> {
        // The same rule `api::agent_register` applies to the name it receives:
        // these values come from an unvouched machine, control characters break
        // the panel's rows, and the length must be bounded. Six of them -- os,
        // kernel, arch, virt, cpu_name, agent_version -- go straight into the
        // anonymous public frame, which is rebuilt and pushed to every viewer
        // every two seconds, so without a ceiling one node would determine that
        // frame's size.
        let s = |k: &str| {
            f.get(k)
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .chars()
                .filter(|c| !c.is_control())
                .take(128)
                .collect::<String>()
        };
        let n = |k: &str| f.get(k).and_then(|v| v.as_i64()).unwrap_or(0);
        let ip = ip.to_owned();
        let hostname = s("hostname");
        let os = s("os");
        let kernel = s("kernel");
        let arch = s("arch");
        let virt = s("virt");
        let cpu_name = s("cpu_name");
        let (cores, mem, swap, disk) = (n("cpu_cores"), n("mem_total"), n("swap_total"), n("disk_total"));
        let agent_version = s("agent_version");
        let (ipv4, ipv6) = (s("ipv4"), s("ipv6"));
        self.write(Kind::Solo, move |conn| {
            conn.prepare(
                "UPDATE node SET hostname=?2, os=?3, kernel=?4, arch=?5, virt=?6, cpu_name=?7,
                                 cpu_cores=?8, mem_total=?9, swap_total=?10, disk_total=?11,
                                 agent_version=?12, ip=?13, ipv4=?14, ipv6=?15,
                                 country=CASE WHEN ip=?13 THEN country ELSE '' END
                 WHERE id=?1",
            )?
            .execute(params![
                id,
                hostname,
                os,
                kernel,
                arch,
                virt,
                cpu_name,
                cores,
                mem,
                swap,
                disk,
                agent_version,
                ip,
                ipv4,
                ipv6
            ])?;
            Ok(conn.prepare("SELECT country = '' FROM node WHERE id=?1")?.query_row([id], |r| r.get(0))?)
        })
    }

    /// Records the country a lookup returned, unless the node moved to another
    /// address while the lookup was outstanding.
    pub fn set_country(&self, id: i64, cc: &str, ip: &str) -> Result<()> {
        let (cc, ip) = (cc.to_owned(), ip.to_owned());
        self.write(Kind::Solo, move |conn| {
            conn.prepare("UPDATE node SET country=?2 WHERE id=?1 AND ip=?3")?.execute(params![id, cc, ip])?;
            Ok(())
        })
    }
}

/// Every column of `node`, in the order [`row_to_node`] reads them. Spelled out
/// rather than `SELECT *` so a schema change cannot silently shift a field into
/// the wrong slot.
const NODE_COLUMNS: &str = "id, name, token_hash, sort, public, price, currency, billing_cycle, \
     expires_at, remark, traffic_limit, traffic_mode, traffic_reset_day, hostname, os, kernel, arch, \
     virt, cpu_name, cpu_cores, mem_total, swap_total, disk_total, agent_version, ip, ipv4, ipv6, \
     country, last_seen, notify, down_since, created_at, priority, bandwidth_up, bandwidth_down, has_ipv4, has_ipv6, online_since, traffic_unit";

fn row_to_node(r: &duckdb::Row<'_>) -> Node {
    let s = |i: usize| r.get::<_, String>(i).unwrap_or_default();
    let n = |i: usize| r.get::<_, i64>(i).unwrap_or(0);
    Node {
        id: n(0),
        name: s(1),
        public: r.get::<_, bool>(4).unwrap_or(false),
        sort: n(3),
        price: r.get::<_, f64>(5).unwrap_or(0.0),
        currency: s(6),
        billing_cycle: s(7),
        expires_at: r.get::<_, Option<String>>(8).unwrap_or(None),
        remark: s(9),
        traffic_limit: n(10),
        traffic_mode: s(11),
        traffic_reset_day: n(12).clamp(0, u32::MAX as i64) as u32,
        hostname: s(13),
        os: s(14),
        kernel: s(15),
        arch: s(16),
        virt: s(17),
        cpu_name: s(18),
        cpu_cores: n(19),
        mem_total: n(20),
        swap_total: n(21),
        disk_total: n(22),
        agent_version: s(23),
        ip: s(24),
        ipv4: s(25),
        ipv6: s(26),
        country: s(27),
        last_seen: n(28),
        notify: r.get::<_, bool>(29).unwrap_or(false),
        down_since: n(30),
        created_at: n(31),
        priority: n(32),
        bandwidth_up: r.get(33).unwrap_or(0.0),
        bandwidth_down: r.get(34).unwrap_or(0.0),
        has_ipv4: r.get(35).unwrap_or(false),
        has_ipv6: r.get(36).unwrap_or(false),
        online_since: n(37),
        traffic_unit: s(38),
    }
}
