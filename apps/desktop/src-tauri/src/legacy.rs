// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
//! What earlier versions left behind. One database is imported. Only a database
//! whose records were all seen in the current one is deleted automatically; the
//! content of WebView stores and other files cannot be compared, so they are kept.
use crate::{
    files::{self, Locations},
    storage::{db_error, immediate, is_empty_collection, read_vault, set_meta},
};
use rusqlite::{
    Connection, OpenFlags, OptionalExtension, ToSql,
    types::{ToSqlOutput, Type, ValueRef},
};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    hash::{DefaultHasher, Hash, Hasher},
    path::{Path, PathBuf},
    time::Duration,
};

/// JSON object: path of a database to the digest of the rows that were verified.
/// Removed with the last old copy.
pub const VERIFIED: &str = "legacy_verified";

/// The stored bytes, because text in a damaged row may not be valid UTF-8.
#[derive(PartialEq)]
pub struct Cell {
    kind: Type,
    bytes: Vec<u8>,
}

impl From<ValueRef<'_>> for Cell {
    fn from(value: ValueRef<'_>) -> Self {
        Self {
            kind: value.data_type(),
            bytes: match value {
                ValueRef::Text(bytes) | ValueRef::Blob(bytes) => bytes.to_vec(),
                other => format!("{other:?}").into_bytes(),
            },
        }
    }
}

impl ToSql for Cell {
    fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
        Ok(ToSqlOutput::Borrowed(match self.kind {
            Type::Blob => ValueRef::Blob(&self.bytes),
            _ => ValueRef::Text(&self.bytes),
        }))
    }
}

type Rows = Vec<(Cell, Cell)>;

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

fn is_empty_row(key: &Cell, value: &Cell) -> bool {
    let texts = (str::from_utf8(&key.bytes), str::from_utf8(&value.bytes));
    value.kind == Type::Text
        && matches!(texts, (Ok(key), Ok(value)) if is_empty_collection(key, value))
}

/// Only notices that a database changed after it was verified. If another
/// compiler version hashes differently, the database is kept.
fn fingerprint(rows: &Rows) -> String {
    let mut hasher = DefaultHasher::new();
    for cell in rows.iter().flat_map(|(key, value)| [key, value]) {
        (cell.kind.to_string(), &cell.bytes).hash(&mut hasher);
    }
    format!("{:016x}", hasher.finish())
}

fn read_rows(connection: &Connection) -> Result<Rows, String> {
    connection
        .prepare("SELECT key, value FROM local_state ORDER BY key")
        .and_then(|mut statement| {
            statement
                .query_map([], |row| {
                    Ok((row.get_ref(0)?.into(), row.get_ref(1)?.into()))
                })?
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
        .filter(|path| files::is_present(path) && !locations.is_current(path))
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
        Err(error) => Err(format!(
            "legacy_migration_failed: {}: {error}",
            files::describe(&source.path)
        )),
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
/// written here. v0.1.5 always wrote all collections, so rows without entries can
/// mean that the user deleted them. The source is kept until the vault is created.
pub fn import(connection: &mut Connection, databases: &[Database]) -> Result<(), String> {
    if databases.is_empty() {
        return Ok(());
    }
    let transaction = immediate(connection)?;
    let (generation, envelope) = read_vault(&transaction)?;
    if generation != 0 || envelope.is_some() || !read_rows(&transaction)?.is_empty() {
        return Ok(());
    }
    let Some((path, rows)) = source(databases)? else {
        return Ok(());
    };
    for (key, value) in rows {
        transaction
            .execute(
                "INSERT INTO local_state (key, value) VALUES (?1, ?2)",
                (key, value),
            )
            .map_err(db_error)?;
    }
    if read_rows(&transaction)? != *rows {
        return Err(format!(
            "legacy_migration_failed: {}: copy_verification_failed",
            files::describe(path)
        ));
    }
    // An instance that saw the empty database must not write over the import.
    transaction
        .execute("UPDATE vault_state SET generation = 1 WHERE id = 1", [])
        .map_err(db_error)?;
    transaction.commit().map_err(db_error)
}

/// Whether the current row still has every entry of the old one. An entry with the
/// same id counts, because the user may have edited it here; a missing one does not.
fn is_covered(old: &(Cell, Cell), current: &Rows) -> bool {
    if is_empty_row(&old.0, &old.1) || current.contains(old) {
        return true;
    }
    let entries = |cell: &Cell| -> Option<Vec<Value>> {
        match serde_json::from_slice(&cell.bytes).ok()? {
            Value::Array(entries) => Some(entries),
            // The layout: positions are not records, links are.
            Value::Object(mut layout) => match layout.remove("links")? {
                Value::Array(links) => Some(links),
                _ => None,
            },
            _ => None,
        }
    };
    let id = |entry: &Value| {
        ["id", "captureId"]
            .iter()
            .find_map(|name| entry.get(name)?.as_str().map(String::from))
    };
    let Some(new) = current.iter().find(|row| row.0 == old.0) else {
        return false;
    };
    let (Some(old), Some(new)) = (entries(&old.1), entries(&new.1)) else {
        return false;
    };
    let ids = new.iter().filter_map(id).collect::<BTreeSet<_>>();
    old.iter()
        .all(|entry| new.contains(entry) || id(entry).is_some_and(|id| ids.contains(&id)))
}

/// Remembers every database whose records are all in the current one, because
/// they can no longer be compared once the vault is created. Replaces earlier
/// results: the current rows may have lost records since. Not for a vault.
pub fn verify(connection: &Connection, databases: &[Database]) -> Result<(), String> {
    let mut verified = BTreeMap::new();
    if !databases.is_empty() {
        let current = read_rows(connection)?;
        for database in databases {
            if let Ok(rows) = &database.rows
                && rows.iter().all(|row| is_covered(row, &current))
            {
                verified.insert(files::describe(&database.path), fingerprint(rows));
            }
        }
    }
    if verified == read_verified(connection)? {
        return Ok(());
    }
    write_verified(connection, &verified)
}

pub struct Survey {
    /// Verified, or without any file.
    pub deletable: Vec<PathBuf>,
    /// May hold something that is not in the current database.
    pub kept: Vec<PathBuf>,
}

/// Sorts what earlier versions left behind.
pub fn survey(
    connection: &Connection,
    locations: &Locations,
    databases: &[Database],
) -> Result<Survey, String> {
    let verified = read_verified(connection)?;
    // A verified database that is gone may have left a journal in an interrupted clean-up.
    let is_settled = |path: &Path| {
        databases
            .iter()
            .find(|database| database.path == path)
            .map_or_else(
                || verified.contains_key(&files::describe(path)),
                |own| own.is_verified(&verified),
            )
    };
    let mut deletable = Vec::new();
    let mut kept = Vec::new();
    let is_present = |path: &&PathBuf| files::is_present(path);
    for directory in locations.legacy_data.iter().filter(is_present) {
        let holds_current = locations.is_current(directory);
        if files::is_link(directory) {
            if !holds_current {
                kept.push(directory.clone());
            }
            continue;
        }
        let (settled, open): (Vec<_>, Vec<_>) = files::LEGACY_DATABASE_NAMES
            .map(|name| directory.join(name))
            .into_iter()
            .filter(|path| !locations.is_current(path))
            .partition(|path| is_settled(path));
        if !holds_current && open.iter().any(|path| files::is_present(path)) {
            kept.push(directory.clone());
            continue;
        }
        let settled = settled
            .iter()
            .flat_map(|path| files::database_files(path))
            .collect::<Vec<_>>();
        if holds_current {
            let others = locations.without_current(directory);
            kept.extend(
                others
                    .into_iter()
                    .filter(|p| files::holds_files(p, &settled)),
            );
            deletable.extend(settled);
            continue;
        }
        let known = [settled.as_slice(), &locations.current_links(directory)[..]].concat();
        if !files::holds_files(directory, &known) {
            let mut contents = files::with_contents(directory);
            contents.retain(|path| !locations.is_current(path));
            deletable.extend(contents);
        } else {
            deletable.extend(settled);
            kept.push(directory.clone());
        }
    }
    for path in locations
        .uncompared()
        .filter(is_present)
        .flat_map(|place| locations.without_current(place))
    {
        if !files::holds_files(&path, &locations.current_links(&path)) {
            let mut contents = files::with_contents(&path);
            contents.retain(|path| !locations.is_current(path));
            deletable.extend(contents);
        } else {
            kept.push(path);
        }
    }
    Ok(Survey { deletable, kept })
}
