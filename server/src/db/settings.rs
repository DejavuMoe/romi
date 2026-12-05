//! Key-value settings.

use std::sync::atomic::Ordering;

use anyhow::Result;
use duckdb::{params, OptionalExt};

use super::{Db, Kind};

impl Db {
    // ---- settings ----

    pub fn get(&self, key: &str) -> Option<String> {
        if self.0.closed.load(Ordering::SeqCst) {
            return None;
        }
        self.0.settings.read().unwrap_or_else(|e| e.into_inner()).get(key).cloned()
    }

    /// Reconnect grace in seconds, read from the in-memory settings cache so
    /// `touch_seen` needs no correlated subquery.
    pub(super) fn online_grace_secs(&self) -> i64 {
        self.get("online_grace_minutes")
            .and_then(|v| v.parse::<i64>().ok())
            .map_or(300, |m| m.saturating_mul(60))
    }

    pub fn set(&self, key: &str, value: &str) -> Result<()> {
        let (key, value) = (key.to_owned(), value.to_owned());
        let cache = self.0.settings.clone();
        self.write(Kind::Solo, move |conn| {
            conn.prepare(
                "INSERT INTO setting (key, value) VALUES (?1, ?2)
                 ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            )?
            .execute(params![key, value])?;
            cache.write().unwrap_or_else(|e| e.into_inner()).insert(key, value);
            Ok(())
        })
    }

    /// Stores several settings in one transaction, so a save lands whole or not
    /// at all. Written one key at a time, a failure or a database replacement
    /// part-way left half a form saved under a response that said it failed.
    ///
    /// `end_sessions` ends every login in the same transaction, for a changed
    /// sign-in credential: as a second write, a replacement queued in between
    /// refused it, and the password was changed with every old session valid.
    ///
    /// A `maintenance_days` that differs from the stored one starts its schedule
    /// at `now`. The same value leaves the schedule alone: saving the form again
    /// is not choosing the period again.
    pub fn set_all(&self, entries: Vec<(String, String)>, end_sessions: bool, now: i64) -> Result<()> {
        let settings_cache = self.0.settings.clone();
        let sessions_cache = self.0.sessions.clone();
        self.write(Kind::Solo, move |conn| {
            let tx = conn.unchecked_transaction()?;
            let put = |key: &str, value: &str| -> Result<()> {
                tx.prepare(
                    "INSERT INTO setting (key, value) VALUES (?1, ?2)
                     ON CONFLICT (key) DO UPDATE SET value = excluded.value",
                )?
                .execute(params![key, value])?;
                Ok(())
            };
            let mut applied = Vec::with_capacity(entries.len() + 1);
            for (key, value) in &entries {
                if key == "maintenance_days" {
                    let stored: Option<String> = tx
                        .query_row("SELECT value FROM setting WHERE key = 'maintenance_days'", [], |r| {
                            r.get(0)
                        })
                        .optional()?;
                    if stored.as_deref().unwrap_or("0") != value {
                        let stamp = now.to_string();
                        put("maintenance_last", &stamp)?;
                        applied.push(("maintenance_last".to_owned(), stamp));
                    }
                }
                put(key, value)?;
                applied.push((key.clone(), value.clone()));
            }
            if end_sessions {
                tx.execute("DELETE FROM session", [])?;
            }
            tx.commit()?;
            let mut cache = settings_cache.write().unwrap_or_else(|e| e.into_inner());
            for (k, v) in applied {
                cache.insert(k, v);
            }
            drop(cache);
            if end_sessions {
                sessions_cache.write().unwrap_or_else(|e| e.into_inner()).clear();
            }
            Ok(())
        })
    }

    /// The site's name as pages and notifications show it: `romi` until one is
    /// set. An empty or blank name is no name. Neither is `Monitor`, which the
    /// settings form used to fill in by itself and save with every other
    /// change, so a stored `Monitor` is not a choice anyone made.
    pub fn site_name(&self) -> String {
        self.get("site_name")
            .map(|name| name.trim().to_owned())
            .filter(|name| !name.is_empty() && name != "Monitor")
            .unwrap_or_else(|| "romi".into())
    }
}
