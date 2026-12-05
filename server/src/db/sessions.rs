//! Login sessions.

use std::sync::atomic::Ordering;

use anyhow::Result;
use duckdb::params;

use crate::clock;

use super::{Db, Kind};

impl Db {
    // ---- sessions ----

    pub fn create_session(&self, token_hash: &str, expires_at: i64) -> Result<()> {
        let hash = token_hash.to_owned();
        let cache = self.0.sessions.clone();
        self.write(Kind::Solo, move |conn| {
            conn.execute(
                "INSERT INTO session (token_hash, expires_at) VALUES (?1, ?2)
                 ON CONFLICT (token_hash) DO UPDATE SET expires_at = excluded.expires_at",
                params![hash, expires_at],
            )?;
            cache.write().unwrap_or_else(|e| e.into_inner()).insert(hash, expires_at);
            Ok(())
        })
    }

    pub fn session_valid(&self, token_hash: &str) -> bool {
        if self.0.closed.load(Ordering::SeqCst) {
            return false;
        }
        self.0
            .sessions
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(token_hash)
            .is_some_and(|&exp| exp > clock::now())
    }

    /// Live sessions, newest first. Expired rows are filtered here rather than
    /// left to `expire_sessions`, which sweeps only once an hour.
    pub fn sessions(&self) -> Result<Vec<(String, i64)>> {
        self.ensure_open()?;
        let now = clock::now();
        let mut rows: Vec<(String, i64)> = self
            .0
            .sessions
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .filter(|&(_, &exp)| exp > now)
            .map(|(hash, &exp)| (hash.clone(), exp))
            .collect();
        rows.sort_by_key(|a| std::cmp::Reverse(a.1));
        Ok(rows)
    }

    pub fn drop_session(&self, token_hash: &str) -> Result<()> {
        let hash = token_hash.to_owned();
        let cache = self.0.sessions.clone();
        self.write(Kind::Solo, move |conn| {
            conn.execute("DELETE FROM session WHERE token_hash=?1", [&hash])?;
            cache.write().unwrap_or_else(|e| e.into_inner()).remove(&hash);
            Ok(())
        })
    }

    /// Invalidates every login. Used when the admin password changes, and after a
    /// restore.
    pub fn drop_all_sessions(&self) -> Result<()> {
        let cache = self.0.sessions.clone();
        self.write(Kind::Solo, move |conn| {
            conn.execute("DELETE FROM session", [])?;
            cache.write().unwrap_or_else(|e| e.into_inner()).clear();
            Ok(())
        })
    }

    pub fn expire_sessions(&self) -> Result<()> {
        let cache = self.0.sessions.clone();
        self.write(Kind::Solo, move |conn| {
            let now = clock::now();
            conn.execute("DELETE FROM session WHERE expires_at <= ?1", [now])?;
            cache.write().unwrap_or_else(|e| e.into_inner()).retain(|_, &mut exp| exp > now);
            Ok(())
        })
    }
}
