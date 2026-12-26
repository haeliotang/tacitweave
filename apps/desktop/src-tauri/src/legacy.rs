// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
//! Databases left by earlier bundle identifiers. One is imported; any of them is
//! deleted automatically only after its records were seen in the current database.
use crate::{
    files::{self, Locations},
    storage::{db_error, immediate, is_empty_collection, read_vault, set_meta},
};
use rusqlite::{Connection, OpenFlags, OptionalExtension, types::Value};
use std::{
    collections::BTreeMap,
    hash::{DefaultHasher, Hash, Hasher},
    iter,
    path::{Path, PathBuf},
    time::Duration,
};

/// JSON object: path of a database, or of a cleared directory, to the digest of
/// the rows that were verified. Removed with the last old copy.
pub const VERIFIED: &str = "legacy_verified";

type Rows = Vec<(String, Value)>;

pub struct Database {
    path: PathBuf,
    rows: Result<Rows, String>,
}

impl Database {
    /// A database that cannot be read may hold records.
    fn holds_records(&self) -> bool {
        self.rows.as_ref().map_or(true, holds_records)
    }

    fn is_verified(&self, verified: &BTreeMap<String, String>) -> bool {
        !self.holds_records()
            || self.rows.as_ref().is_ok_and(|rows| {
                verified.get(&files::describe(&self.path)) == Some(&fingerprint(rows))
            })
    }
}

fn holds_records(rows: &Rows) -> bool {
    rows.iter().any(|(key, value)| !is_empty_row(key, value))
}

fn is_empty_row(key: &str, value: &Value) -> bool {
    matches!(value, Value::Text(text) if is_empty_collection(key, text))
}

/// Only notices that a database changed after it was verified. If another
/// compiler version hashes differently, the database is kept.
fn fingerprint(rows: &Rows) -> String {
    let mut hasher = DefaultHasher::new();
    for (key, value) in rows {
        key.hash(&mut hasher);
        match value {
            Value::Text(text) => text.hash(&mut hasher),
            Value::Blob(bytes) => bytes.hash(&mut hasher),
            other => format!("{other:?}").hash(&mut hasher),
        }
    }
    format!("{:016x}", hasher.finish())
}

fn read_rows(connection: &Connection) -> Result<Rows, String> {
    connection
        .prepare("SELECT key, value FROM local_state ORDER BY key")
        .and_then(|mut statement| {
            statement
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect()
        })
        .map_err(db_error)
}

fn read_database(path: &Path) -> Result<Rows, String> {
    // Read-write, because an interrupted older app may have left a journal to roll back.
    let connection = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(db_error)?;
    connection
        .busy_timeout(Duration::from_secs(5))
        .map_err(db_error)?;
    let integrity: String = connection
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .map_err(db_error)?;
    if integrity != "ok" {
        return Err(format!("database_corrupt: {integrity}"));
    }
    let exists: bool = connection
        .query_row(
            "SELECT count(*) > 0 FROM sqlite_master WHERE type = 'table' AND name = 'local_state'",
            [],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    if exists {
        read_rows(&connection)
    } else {
        Ok(Rows::new())
    }
}

pub fn read_all(locations: &Locations) -> Vec<Database> {
    locations
        .legacy_data
        .iter()
        .flat_map(|directory| files::LEGACY_DATABASE_NAMES.map(|name| directory.join(name)))
        .filter(|path| files::is_present(path))
        .map(|path| Database {
            rows: read_database(&path),
            path,
        })
        .collect()
}

/// The first database with records, or an error if that one cannot be read.
pub fn source(databases: &[Database]) -> Result<Option<(&Path, &Rows)>, String> {
    let Some(source) = databases.iter().find(|database| database.holds_records()) else {
        return Ok(None);
    };
    match &source.rows {
        Ok(rows) => Ok(Some((&source.path, rows))),
        Err(error) => Err(format!("legacy_migration_failed: {error}")),
    }
}

fn read_verified(connection: &Connection) -> Result<BTreeMap<String, String>, String> {
    let text: Option<String> = connection
        .query_row(
            "SELECT value FROM local_meta WHERE key = ?1",
            [VERIFIED],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_error)?;
    Ok(text
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default())
}

fn write_verified(
    connection: &Connection,
    verified: &BTreeMap<String, String>,
) -> Result<(), String> {
    let text = serde_json::to_string(verified).map_err(|error| error.to_string())?;
    set_meta(connection, VERIFIED, &text)
}

/// Copies the first legacy database with records, provided that nothing was ever
/// written here. The source is kept until the vault is created.
pub fn import(connection: &mut Connection, databases: &[Database]) -> Result<(), String> {
    let Ok(Some((_, rows))) = source(databases) else {
        return Ok(());
    };
    let transaction = immediate(connection)?;
    let (generation, envelope) = read_vault(&transaction)?;
    if generation != 0 || envelope.is_some() || holds_records(&read_rows(&transaction)?) {
        return Ok(());
    }
    transaction
        .execute("DELETE FROM local_state", [])
        .map_err(db_error)?;
    for (key, value) in rows {
        transaction
            .execute(
                "INSERT INTO local_state (key, value) VALUES (?1, ?2)",
                (key, value),
            )
            .map_err(db_error)?;
    }
    if read_rows(&transaction)? != *rows {
        return Err("legacy_migration_failed: copy_verification_failed".into());
    }
    // An instance that saw the empty database must not write over the import.
    transaction
        .execute("UPDATE vault_state SET generation = 1 WHERE id = 1", [])
        .map_err(db_error)?;
    transaction.commit().map_err(db_error)
}

/// Remembers every database whose records are all in the current one, because
/// they can no longer be compared once the vault is created.
pub fn verify(connection: &Connection, databases: &[Database]) -> Result<(), String> {
    let mut verified = read_verified(connection)?;
    let unknown = databases
        .iter()
        .filter(|database| !database.is_verified(&verified))
        .filter_map(|database| Some((&database.path, database.rows.as_ref().ok()?)))
        .collect::<Vec<_>>();
    if unknown.is_empty() {
        return Ok(());
    }
    let current = read_rows(connection)?;
    let before = verified.clone();
    for (path, rows) in unknown {
        let is_covered =
            |row: &(String, Value)| is_empty_row(&row.0, &row.1) || current.contains(row);
        if rows.iter().all(is_covered) {
            verified.insert(files::describe(path), fingerprint(rows));
        }
    }
    if verified == before {
        return Ok(());
    }
    write_verified(connection, &verified)
}

/// Old locations that may hold records nobody imported. The WebView store of an
/// identifier mirrored its database, so it is judged by that database.
pub fn unverified(
    connection: &Connection,
    locations: &Locations,
    databases: &[Database],
) -> Result<Vec<PathBuf>, String> {
    let verified = read_verified(connection)?;
    let is_verified = |directory: &Path| {
        let mut own = databases
            .iter()
            .filter(|database| database.path.starts_with(directory))
            .peekable();
        if own.peek().is_some() {
            own.all(|database| database.is_verified(&verified))
        } else {
            verified
                .keys()
                .any(|path| Path::new(path).starts_with(directory))
        }
    };
    Ok(locations
        .legacy_data
        .iter()
        .filter(|directory| !is_verified(directory))
        .flat_map(|directory| {
            let web = locations
                .legacy_web
                .iter()
                .filter(|path| path.file_name() == directory.file_name());
            iter::once(directory).chain(web)
        })
        .filter(|path| files::is_present(path))
        .cloned()
        .collect())
}

/// After an explicit "delete everything", what is still there may go as well.
pub fn mark_cleared(connection: &Connection, locations: &Locations) -> Result<(), String> {
    let cleared = locations
        .legacy_data
        .iter()
        .map(|directory| (files::describe(directory), "cleared".to_string()))
        .collect();
    write_verified(connection, &cleared)
}
