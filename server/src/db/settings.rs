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
}
