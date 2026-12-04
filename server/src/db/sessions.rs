//! Login sessions.

use anyhow::Result;
use duckdb::{params, OptionalExt};

use crate::clock;

use super::{Db, Kind};

impl Db {
    // ---- sessions ----

    pub fn create_session(&self, token_hash: &str, expires_at: i64) -> Result<()> {
        let hash = token_hash.to_owned();
        self.write(Kind::Solo, move |conn| {
            conn.execute(
                "INSERT INTO session (token_hash, expires_at) VALUES (?1, ?2)
                 ON CONFLICT (token_hash) DO UPDATE SET expires_at = excluded.expires_at",
                params![hash, expires_at],
            )?;
            Ok(())
        })
    }

    pub fn session_valid(&self, token_hash: &str) -> bool {
        let hash = token_hash.to_owned();
        self.read_short(move |conn| {
            Ok(conn
                .prepare("SELECT 1 FROM session WHERE token_hash=?1 AND expires_at > ?2")?
                .query_row(params![hash, clock::now()], |_| Ok(()))
                .optional()?
                .is_some())
        })
        .unwrap_or(false)
    }

    /// Live sessions, newest first. Expired rows are filtered here rather than
    /// left to `expire_sessions`, which sweeps only once an hour.
    pub fn sessions(&self) -> Result<Vec<(String, i64)>> {
        self.read_short(|conn| {
            let mut stmt = conn.prepare(
                "SELECT token_hash, expires_at FROM session WHERE expires_at > ?1 ORDER BY expires_at DESC",
            )?;
            let rows = stmt
                .query_map([clock::now()], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<duckdb::Result<Vec<_>>>()?;
            Ok(rows)
        })
    }

    pub fn drop_session(&self, token_hash: &str) -> Result<()> {
        let hash = token_hash.to_owned();
        self.write(Kind::Solo, move |conn| {
            conn.execute("DELETE FROM session WHERE token_hash=?1", [hash])?;
            Ok(())
        })
    }

    /// Invalidates every login. Used when the admin password changes, and after a
    /// restore.
    pub fn drop_all_sessions(&self) -> Result<()> {
        self.write(Kind::Solo, move |conn| {
            conn.execute("DELETE FROM session", [])?;
            Ok(())
        })
    }

    /// Stores a changed sign-in credential and ends every login in the same
    /// transaction. As two writes, a database replacement queued between them
    /// refused the second: the password was changed and every old session
    /// stayed valid, with the request reporting a failure.
    pub fn set_credential(&self, key: &str, value: &str) -> Result<()> {
        let (key, value) = (key.to_owned(), value.to_owned());
        self.write(Kind::Solo, move |conn| {
            let tx = conn.unchecked_transaction()?;
            tx.execute(
                "INSERT INTO setting (key, value) VALUES (?1, ?2)
                 ON CONFLICT (key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )?;
            tx.execute("DELETE FROM session", [])?;
            tx.commit()?;
            Ok(())
        })
    }

    pub fn expire_sessions(&self) -> Result<()> {
        self.write(Kind::Solo, move |conn| {
            conn.execute("DELETE FROM session WHERE expires_at <= ?1", [clock::now()])?;
            Ok(())
        })
    }
}
