//! Key-value settings.

use anyhow::Result;
use duckdb::{params, OptionalExt};

use super::{Db, Kind};

impl Db {
    // ---- settings ----

    pub fn get(&self, key: &str) -> Option<String> {
        self.read_short(|conn| {
            let mut stmt = conn.prepare("SELECT value FROM setting WHERE key = ?1")?;
            Ok(stmt.query_row([key], |r| r.get::<_, String>(0)).optional()?)
        })
        .ok()
        .flatten()
    }

    pub fn set(&self, key: &str, value: &str) -> Result<()> {
        let (key, value) = (key.to_owned(), value.to_owned());
        self.write(Kind::Solo, move |conn| {
            conn.prepare(
                "INSERT INTO setting (key, value) VALUES (?1, ?2)
                 ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            )?
            .execute(params![key, value])?;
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
            for (key, value) in &entries {
                if key == "maintenance_days" {
                    let stored: Option<String> = tx
                        .query_row("SELECT value FROM setting WHERE key = 'maintenance_days'", [], |r| {
                            r.get(0)
                        })
                        .optional()?;
                    if stored.as_deref().unwrap_or("0") != value {
                        put("maintenance_last", &now.to_string())?;
                    }
                }
                put(key, value)?;
            }
            if end_sessions {
                tx.execute("DELETE FROM session", [])?;
            }
            tx.commit()?;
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
