// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
//! The only writer of persistent state. Each transition is one IMMEDIATE
//! transaction guarded by a generation number. See security/CRYPTO-ARCHITECTURE.md.
use crate::{
    files::{self, Locations},
    legacy,
};
use rusqlite::{Connection, ErrorCode, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{Mutex, MutexGuard},
    time::Duration,
};

const DATABASE_SCHEMA_VERSION: i64 = 3;
const ENVELOPE_FORMAT: &str = "tacitweave-envelope";
const ENVELOPE_VERSION: u64 = 2;
/// The one encrypted format that v0.1.5 and earlier stored in `local_state`.
const LEGACY_FORMAT: &str = "encrypted-local-state-v1";
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// The same plaintext limit as `cryptoPolicy.maxPlaintextBytes`.
pub const MAX_PLAINTEXT_BYTES: usize = 32 * 1024 * 1024;
/// Base64 of the largest ciphertext, plus room for the envelope header.
pub const MAX_ENVELOPE_BYTES: usize = (MAX_PLAINTEXT_BYTES + 16).div_ceil(3) * 4 + 64 * 1024;

const BUSY: &str = "database_busy";
/// How long to wait for another program that uses an old database.
const PATIENCE: Duration = Duration::from_secs(5);
/// The same for a mere look at every load.
const SHORT_PATIENCE: Duration = Duration::from_millis(200);
/// Set in the transaction that creates the vault and removed once no plaintext
/// copy is left, so that an interrupted clean-up is resumed.
const PENDING_CLEANUP: &str = "pending_cleanup";

/// Row key, snapshot field, and whether the value is an array.
const COLLECTIONS: [(&str, &str, bool); 7] = [
    ("motifs", "motifs", true),
    ("relationships", "relationships", true),
    ("field", "field", false),
    ("signals", "signals", true),
    ("captures", "captures", true),
    ("symbolic_sessions", "symbolicSessions", true),
    ("experience_spaces", "spaces", true),
];

#[derive(Debug, Serialize, PartialEq, Clone, Copy)]
#[serde(rename_all = "kebab-case")]
pub enum Mode {
    Empty,
    Plain,
    Vault,
    LegacyEncrypted,
    Conflict,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedState {
    pub generation: i64,
    pub mode: Mode,
    /// Present whenever there are plaintext rows, also in `conflict`.
    pub snapshot: Option<Value>,
    /// The stored text, unparsed: the frontend decides whether it can read it.
    pub envelope: Option<String>,
    pub legacy_encrypted: Option<String>,
    /// Rows that `snapshot` and `legacyEncrypted` do not represent.
    pub unreadable_keys: Vec<String>,
    /// The same rows as stored, so that an export of the raw data is complete.
    pub unreadable_rows: Vec<UnreadableRow>,
    /// Old places that may hold something that is not in the current database.
    /// They are never deleted automatically.
    pub unimported: Vec<String>,
    /// As in `Cleaned`, from the last clean-up.
    pub leftovers: Vec<String>,
    pub remnants: Remnants,
}

/// What the current database file still holds of the content that was to be
/// deleted from it. Kept apart from `leftovers`, because the file also holds the
/// current records and must not be named as something to delete.
#[derive(Debug, Serialize, PartialEq, Clone, Copy)]
#[serde(rename_all = "kebab-case")]
pub enum Remnants {
    None,
    /// The rows are gone but the file was not compacted. Tried again later.
    Traces,
    /// Nothing was deleted from it.
    Records,
    /// The same, because the database is a link: its target is not deleted.
    Linked,
}

#[derive(Debug, Serialize)]
pub struct UnreadableRow {
    pub key: String,
    pub value: String,
    /// `text`, or `hex` for bytes that are not text.
    pub encoding: &'static str,
}

impl UnreadableRow {
    fn new(key: &str, bytes: &[u8]) -> Self {
        let (value, encoding) = match str::from_utf8(bytes) {
            Ok(text) => (text.to_string(), "text"),
            Err(_) => (
                bytes.iter().map(|byte| format!("{byte:02x}")).collect(),
                "hex",
            ),
        };
        Self {
            key: key.to_string(),
            value,
            encoding,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct Generation {
    pub generation: i64,
}

#[derive(Debug, Serialize)]
pub struct Cleaned {
    pub generation: i64,
    /// Old copies that should be gone but could not be deleted. Never the
    /// current database, see `remnants`.
    pub leftovers: Vec<String>,
    /// As in `LoadedState`, after the change.
    pub unimported: Vec<String>,
    pub remnants: Remnants,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnvelopeHead {
    format: String,
    version: u64,
    vault_id: String,
    key_epoch: u64,
    revision: u64,
}

pub fn db_error(error: rusqlite::Error) -> String {
    match error.sqlite_error_code() {
        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => BUSY.into(),
        Some(ErrorCode::DiskFull) => "disk_full".into(),
        Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase) => {
            format!("database_corrupt: {error}")
        }
        _ => format!("database_error: {error}"),
    }
}

/// None for anything this build does not understand.
fn envelope_head(text: &str) -> Option<EnvelopeHead> {
    let head: EnvelopeHead = serde_json::from_str(text).ok()?;
    let counter = |value: u64| (1..=MAX_SAFE_INTEGER).contains(&value);
    (head.format == ENVELOPE_FORMAT
        && head.version == ENVELOPE_VERSION
        && !head.vault_id.is_empty()
        && counter(head.key_epoch)
        && counter(head.revision))
    .then_some(head)
}

fn is_known_legacy(text: &str) -> bool {
    #[derive(Deserialize)]
    struct Head {
        version: String,
    }
    serde_json::from_str::<Head>(text).is_ok_and(|head| head.version == LEGACY_FORMAT)
}

fn is_valid_collection(value: &Value, is_array: bool) -> bool {
    if is_array {
        return value.is_array();
    }
    value.get("version").and_then(Value::as_str) == Some("field-layout-v1")
        && value.get("positions").is_some_and(Value::is_object)
        && value.get("links").is_some_and(Value::is_array)
}

fn empty_collection(is_array: bool) -> Value {
    if is_array {
        json!([])
    } else {
        json!({ "version": "field-layout-v1", "positions": {}, "links": [] })
    }
}

/// True for a known collection without entries. v0.1.5 always wrote all of them.
pub fn is_empty_collection(key: &str, text: &str) -> bool {
    COLLECTIONS.iter().any(|(row_key, _, is_array)| {
        *row_key == key
            && serde_json::from_str::<Value>(text)
                .is_ok_and(|value| value == empty_collection(*is_array))
    })
}

fn snapshot_rows(snapshot: &Value) -> Result<Vec<(&'static str, String)>, String> {
    let mut rows = Vec::new();
    let mut size = 0;
    for (key, name, is_array) in COLLECTIONS {
        let required = matches!(key, "motifs" | "relationships");
        let text = match snapshot.get(name) {
            Some(value) if is_valid_collection(value, is_array) => value.to_string(),
            None if !required => empty_collection(is_array).to_string(),
            _ => return Err(format!("invalid_{key}")),
        };
        size += text.len();
        rows.push((key, text));
    }
    if size > MAX_PLAINTEXT_BYTES {
        return Err("payload_too_large".into());
    }
    Ok(rows)
}

fn configure(connection: &Connection) -> Result<(), String> {
    connection
        .busy_timeout(Duration::from_secs(5))
        .map_err(db_error)?;
    // fullfsync only has an effect on macOS, where fsync does not reach the medium.
    connection
        .execute_batch(
            "PRAGMA journal_mode = DELETE;
             PRAGMA synchronous = FULL;
             PRAGMA fullfsync = ON;
             PRAGMA secure_delete = ON;",
        )
        .map_err(db_error)
}

fn create_schema(connection: &mut Connection) -> Result<(), String> {
    let transaction = immediate(connection)?;
    transaction
        .execute_batch(
            "CREATE TABLE IF NOT EXISTS local_meta (
               key TEXT PRIMARY KEY,
               value TEXT NOT NULL,
               updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
             );
             CREATE TABLE IF NOT EXISTS local_state (
               key TEXT PRIMARY KEY,
               value TEXT NOT NULL,
               updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
             );
             CREATE TABLE IF NOT EXISTS vault_state (
               id INTEGER PRIMARY KEY CHECK (id = 1),
               generation INTEGER NOT NULL,
               envelope TEXT,
               updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
             );
             INSERT OR IGNORE INTO vault_state (id, generation) VALUES (1, 0);",
        )
        .map_err(db_error)?;
    transaction
        .execute(
            "INSERT INTO local_meta (key, value) VALUES ('schema_version', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
             WHERE CAST(value AS INTEGER) < CAST(excluded.value AS INTEGER)",
            [DATABASE_SCHEMA_VERSION.to_string()],
        )
        .map_err(db_error)?;
    transaction.commit().map_err(db_error)
}

struct Opened {
    connection: Connection,
    /// See `LoadedState`. Found when opening and again by each clean-up.
    unimported: Vec<String>,
    leftovers: Vec<String>,
    remnants: Remnants,
}

fn open(locations: &Locations) -> Result<Opened, String> {
    files::prepare_directory(locations)?;
    let _lock = files::startup_lock(locations)?;
    let databases = legacy::read_all(locations, PATIENCE);
    let may_import = !files::is_legacy_import_disabled(locations);
    if may_import && !files::is_present(&locations.database()) {
        // Before an empty database exists that would look like a new start.
        legacy::source(&databases)?;
    }
    files::create_database_file(&locations.database())?;
    let mut connection = Connection::open(locations.database()).map_err(db_error)?;
    configure(&connection)?;
    create_schema(&mut connection)?;
    if may_import {
        legacy::import(&mut connection, &databases)?;
    }
    let verified = legacy::verified(&connection, &databases)?;
    let survey = legacy::survey(&verified, locations, &databases);
    let mut opened = Opened {
        connection,
        unimported: describe_all(&survey.kept),
        leftovers: Vec::new(),
        remnants: Remnants::None,
    };
    finish_cleanup(&mut opened, locations);
    Ok(opened)
}

fn describe_all(paths: &[PathBuf]) -> Vec<String> {
    paths.iter().map(|path| files::describe(path)).collect()
}

pub fn immediate(connection: &mut Connection) -> Result<Transaction<'_>, String> {
    connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)
}

pub fn read_vault(connection: &Connection) -> Result<(i64, Option<String>), String> {
    connection
        .query_row(
            "SELECT generation, envelope FROM vault_state WHERE id = 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(db_error)
}

fn load(connection: &mut Connection) -> Result<LoadedState, String> {
    // One read transaction, so that both tables are seen at the same generation.
    let transaction = connection.transaction().map_err(db_error)?;
    let (generation, envelope) = read_vault(&transaction)?;
    let mut snapshot = Map::new();
    let mut has_plaintext = false;
    let mut has_legacy = false;
    let mut legacy_encrypted = None;
    let mut unreadable_rows = Vec::new();
    {
        let mut statement = transaction
            .prepare("SELECT CAST(key AS TEXT), value FROM local_state ORDER BY key")
            .map_err(db_error)?;
        let mut rows = statement.query([]).map_err(db_error)?;
        while let Some(row) = rows.next().map_err(db_error)? {
            let bytes = |index| -> Result<&[u8], String> {
                let value = row.get_ref(index).map_err(db_error)?;
                Ok(value.as_bytes_or_null().ok().flatten().unwrap_or_default())
            };
            let key = String::from_utf8_lossy(bytes(0)?);
            let value = row.get_ref(1).map_err(db_error)?;
            let bytes = bytes(1)?;
            let text = value.as_str().ok();
            if key == "encrypted" {
                has_legacy = true;
                legacy_encrypted = text.map(str::to_string);
                if text.is_none() {
                    unreadable_rows.push(UnreadableRow::new(&key, bytes));
                }
                continue;
            }
            has_plaintext = true;
            let collection = COLLECTIONS.iter().find(|(row_key, ..)| *row_key == key);
            let value = collection.and_then(|(_, name, is_array)| {
                serde_json::from_str::<Value>(text?)
                    .ok()
                    .filter(|value| is_valid_collection(value, *is_array))
                    .map(|value| (*name, value))
            });
            match value {
                Some((name, value)) => {
                    snapshot.insert(name.into(), value);
                }
                None => unreadable_rows.push(UnreadableRow::new(&key, bytes)),
            }
        }
    }
    for (_, name, is_array) in COLLECTIONS {
        snapshot
            .entry(name)
            .or_insert_with(|| empty_collection(is_array));
    }
    let mode = match (envelope.is_some(), has_plaintext, has_legacy) {
        (true, false, false) => Mode::Vault,
        (true, ..) => Mode::Conflict,
        // v0.1.5 wrote the ciphertext before it deleted the plaintext, so if a
        // crash left both, the ciphertext is the newer one.
        (false, _, true) => Mode::LegacyEncrypted,
        (false, true, false) => Mode::Plain,
        (false, false, false) => Mode::Empty,
    };
    Ok(LoadedState {
        generation,
        mode,
        snapshot: has_plaintext.then_some(Value::Object(snapshot)),
        envelope,
        legacy_encrypted,
        unreadable_keys: unreadable_rows.iter().map(|row| row.key.clone()).collect(),
        unreadable_rows,
        unimported: Vec::new(),
        leftovers: Vec::new(),
        remnants: Remnants::None,
    })
}

struct Stored {
    generation: i64,
    envelope: Option<EnvelopeHead>,
    has_plaintext: bool,
    has_legacy: bool,
}

/// The checks shared by both commits. Ciphertext this build cannot identify is
/// never replaced; only `clear_state` may remove it.
fn check_stored(
    transaction: &Transaction<'_>,
    expected_generation: i64,
    resolve_conflict: bool,
) -> Result<Stored, String> {
    let (generation, envelope) = read_vault(transaction)?;
    if generation != expected_generation {
        return Err("generation_conflict".into());
    }
    let envelope = envelope
        .map(|text| envelope_head(&text).ok_or("unsupported_envelope"))
        .transpose()?;
    let legacy: Option<Option<String>> = transaction
        .query_row(
            "SELECT value FROM local_state WHERE key = 'encrypted'",
            [],
            |row| Ok(row.get_ref(0)?.as_str().ok().map(str::to_string)),
        )
        .optional()
        .map_err(db_error)?;
    if let Some(text) = &legacy
        && !text.as_deref().is_some_and(is_known_legacy)
    {
        return Err("unsupported_envelope".into());
    }
    let has_plaintext: bool = transaction
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM local_state WHERE key <> 'encrypted')",
            [],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    if envelope.is_some() && (has_plaintext || legacy.is_some()) && !resolve_conflict {
        return Err("state_conflict".into());
    }
    Ok(Stored {
        generation,
        envelope,
        has_plaintext,
        has_legacy: legacy.is_some(),
    })
}

fn store_vault(
    transaction: &Transaction<'_>,
    generation: i64,
    envelope: Option<&str>,
) -> Result<(), String> {
    let changed = transaction
        .execute(
            "UPDATE vault_state SET generation = ?1, envelope = ?2, updated_at = CURRENT_TIMESTAMP WHERE id = 1",
            (generation, envelope),
        )
        .map_err(db_error)?;
    if changed != 1 {
        return Err("database_error: vault_state row missing".into());
    }
    Ok(())
}

fn commit_plain(
    connection: &mut Connection,
    expected_generation: i64,
    snapshot: &Value,
    leave_vault: bool,
    resolve_conflict: bool,
) -> Result<i64, String> {
    let rows = snapshot_rows(snapshot)?;
    let transaction = immediate(connection)?;
    let stored = check_stored(&transaction, expected_generation, resolve_conflict)?;
    if (stored.envelope.is_some() || stored.has_legacy) && !leave_vault {
        return Err("vault_present".into());
    }
    transaction
        .execute("DELETE FROM local_state WHERE key = 'encrypted'", [])
        .map_err(db_error)?;
    for (key, value) in &rows {
        transaction
            .execute(
                "INSERT INTO local_state (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP",
                (key, value),
            )
            .map_err(db_error)?;
    }
    let generation = stored.generation + 1;
    store_vault(&transaction, generation, None)?;
    transaction.commit().map_err(db_error)?;
    Ok(generation)
}

fn commit_vault(
    connection: &mut Connection,
    locations: &Locations,
    expected_generation: i64,
    envelope: &str,
    resolve_conflict: bool,
) -> Result<i64, String> {
    if envelope.len() > MAX_ENVELOPE_BYTES {
        return Err("payload_too_large".into());
    }
    let next = envelope_head(envelope).ok_or("invalid_envelope")?;
    let databases = match read_vault(connection)? {
        (_, None) => legacy::read_all(locations, PATIENCE),
        _ => Vec::new(),
    };
    let transaction = immediate(connection)?;
    let stored = check_stored(&transaction, expected_generation, resolve_conflict)?;
    if let Some(current) = &stored.envelope
        && current.vault_id == next.vault_id
        && (next.revision <= current.revision || next.key_epoch < current.key_epoch)
    {
        return Err("revision_rollback".into());
    }
    match &stored.envelope {
        // Against the rows that this vault replaces, not those of the last start.
        None => {
            let covered = legacy::covered(&transaction, &databases)?;
            legacy::write_verified(&transaction, &covered)?;
        }
        // Another vault, or one side of a conflict: the records that the old
        // databases were compared with may be the ones discarded here.
        Some(current)
            if current.vault_id != next.vault_id || stored.has_plaintext || stored.has_legacy =>
        {
            legacy::write_verified(&transaction, &BTreeMap::new())?;
        }
        Some(_) => {}
    }
    if stored.envelope.is_none() || stored.has_plaintext || stored.has_legacy {
        set_meta(&transaction, PENDING_CLEANUP, "vacuum")?;
    }
    transaction
        .execute("DELETE FROM local_state", [])
        .map_err(db_error)?;
    let generation = stored.generation + 1;
    store_vault(&transaction, generation, Some(envelope))?;
    transaction.commit().map_err(db_error)?;
    Ok(generation)
}

pub fn set_meta(connection: &Connection, key: &str, value: &str) -> Result<(), String> {
    connection
        .execute(
            "INSERT INTO local_meta (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP",
            (key, value),
        )
        .map(drop)
        .map_err(db_error)
}

/// Runs after the vault is committed, and again at the next start or save until
/// nothing is left. Failure is reported, never fatal: the records are already safe.
fn finish_cleanup(opened: &mut Opened, locations: &Locations) {
    let connection = &opened.connection;
    let step = match pending_step(connection) {
        Ok(step) => step,
        Err(error) => {
            // What was reported before still holds.
            eprintln!("could not read the clean-up state: {error}");
            return;
        }
    };
    opened.leftovers.clear();
    opened.remnants = Remnants::None;
    let Some(step) = step else {
        return;
    };
    if step == "vacuum" {
        let vacuumed = connection
            .execute_batch("VACUUM")
            .map_err(db_error)
            .and_then(|()| set_meta(connection, PENDING_CLEANUP, "files"));
        if let Err(error) = vacuumed {
            eprintln!("could not compact the database: {error}");
            opened.remnants = Remnants::Traces;
        }
    }
    if let Err(error) = files::disable_legacy_import(locations) {
        eprintln!("could not disable the legacy import: {error}");
    }
    let databases = legacy::read_all(locations, PATIENCE);
    let checked = read_vault(connection)
        .and_then(|(_, envelope)| Ok((envelope, legacy::verified(connection, &databases)?)));
    match checked {
        Ok((envelope, verified)) => {
            let survey = legacy::survey(&verified, locations, &databases);
            opened.unimported = describe_all(&survey.kept);
            // Without a vault the old copies are not in the way.
            if envelope.is_some() {
                opened.leftovers = files::remove_all(&survey.deletable);
                if let Err(error) = legacy::forget_deleted(connection) {
                    eprintln!("could not update the clean-up state: {error}");
                }
            }
        }
        Err(error) => {
            // Nothing was deleted, and the clean-up stays pending.
            eprintln!("could not check the old copies: {error}");
            opened.unimported = locations.occupied_old_places();
            return;
        }
    }
    if opened.leftovers.is_empty()
        && opened.remnants == Remnants::None
        && let Err(error) = forget_cleanup(connection)
    {
        eprintln!("could not finish the clean-up: {error}");
    }
}

/// Another instance may have changed the database or the old places meanwhile.
/// Writes and deletes nothing.
fn refresh(opened: &mut Opened, locations: &Locations) -> Result<(), String> {
    let databases = legacy::read_all(locations, SHORT_PATIENCE);
    // One transaction, so that all answers describe the same moment.
    let look = || {
        let transaction = opened
            .connection
            .unchecked_transaction()
            .map_err(db_error)?;
        let (_, envelope) = read_vault(&transaction)?;
        let verified = legacy::verified(&transaction, &databases)?;
        Ok((verified, pending_step(&transaction)?, envelope.is_some()))
    };
    match look() {
        Ok((verified, step, has_vault)) => {
            let survey = legacy::survey(&verified, locations, &databases);
            opened.unimported = describe_all(&survey.kept);
            // Without a vault the old copies are not in the way.
            opened.leftovers = if has_vault && step.is_some() {
                files::still_there(&survey.deletable)
            } else {
                Vec::new()
            };
            opened.remnants = match step.as_deref() {
                Some("vacuum") => Remnants::Traces,
                _ => Remnants::None,
            };
            Ok(())
        }
        // The records cannot be read now either, so do not wait a second time.
        Err(error) if error == BUSY => Err(error),
        Err(error) => {
            eprintln!("could not check the old copies: {error}");
            opened.unimported = locations.occupied_old_places();
            Ok(())
        }
    }
}

fn pending_step(connection: &Connection) -> Result<Option<String>, String> {
    connection
        .query_row(
            "SELECT value FROM local_meta WHERE key = ?1",
            [PENDING_CLEANUP],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_error)
}

fn forget_cleanup(connection: &Connection) -> Result<(), String> {
    connection
        .execute(
            "DELETE FROM local_meta WHERE key IN (?1, ?2)",
            [PENDING_CLEANUP, legacy::VERIFIED],
        )
        .map(drop)
        .map_err(db_error)
}

fn clear_rows(connection: &mut Connection) -> Result<i64, String> {
    let transaction = immediate(connection)?;
    let (generation, _) = read_vault(&transaction)?;
    transaction
        .execute("DELETE FROM local_state", [])
        .map_err(db_error)?;
    forget_cleanup(&transaction)?;
    // Until the caller has compacted the file.
    set_meta(&transaction, PENDING_CLEANUP, "vacuum")?;
    store_vault(&transaction, generation + 1, None)?;
    transaction.commit().map_err(db_error)?;
    Ok(generation + 1)
}

pub struct Store {
    pub locations: Locations,
    /// None until the database could be opened. Each command tries again, so a
    /// failure at start-up reaches the user as an error, not as an empty app.
    opened: Mutex<Option<Opened>>,
}

impl Store {
    pub fn new(locations: Locations) -> Self {
        Self {
            locations,
            opened: Mutex::new(None),
        }
    }

    fn guard(&self) -> Result<MutexGuard<'_, Option<Opened>>, String> {
        self.opened
            .lock()
            .map_err(|_| "database_error: poisoned lock".into())
    }

    fn open<'a>(&self, slot: &'a mut Option<Opened>) -> Result<&'a mut Opened, String> {
        if slot.is_none() {
            *slot = Some(open(&self.locations)?);
        }
        slot.as_mut().ok_or_else(|| "database_error".into())
    }

    pub fn with<T>(
        &self,
        run: impl FnOnce(&mut Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        run(&mut self.open(&mut *self.guard()?)?.connection)
    }

    pub fn load(&self) -> Result<LoadedState, String> {
        let mut slot = self.guard()?;
        let is_open = slot.is_some();
        let opened = self.open(&mut slot)?;
        if is_open {
            refresh(opened, &self.locations)?;
        }
        Ok(LoadedState {
            unimported: opened.unimported.clone(),
            leftovers: opened.leftovers.clone(),
            remnants: opened.remnants,
            ..load(&mut opened.connection)?
        })
    }

    pub fn commit_plain(
        &self,
        expected_generation: i64,
        snapshot: &Value,
        leave_vault: bool,
        resolve_conflict: bool,
    ) -> Result<Generation, String> {
        self.with(|connection| {
            commit_plain(
                connection,
                expected_generation,
                snapshot,
                leave_vault,
                resolve_conflict,
            )
            .map(|generation| Generation { generation })
        })
    }

    pub fn commit_vault(
        &self,
        expected_generation: i64,
        envelope: &str,
        resolve_conflict: bool,
    ) -> Result<Cleaned, String> {
        let mut slot = self.guard()?;
        let opened = self.open(&mut slot)?;
        let generation = commit_vault(
            &mut opened.connection,
            &self.locations,
            expected_generation,
            envelope,
            resolve_conflict,
        )?;
        finish_cleanup(opened, &self.locations);
        Ok(Cleaned {
            generation,
            leftovers: opened.leftovers.clone(),
            unimported: opened.unimported.clone(),
            remnants: opened.remnants,
        })
    }

    /// Tries every location even if one fails; `leftovers` is the result of
    /// looking again afterwards, `remnants` tells about the current database.
    pub fn clear(&self) -> Result<Cleaned, String> {
        let mut slot = self.guard()?;
        // First, so that an interrupted clear cannot be followed by a new import.
        // It also lets the database open after a failed migration.
        files::prepare_directory(&self.locations)?;
        if let Err(error) = files::disable_legacy_import(&self.locations) {
            eprintln!("could not disable the legacy import: {error}");
        }
        let mut remnants = Remnants::None;
        let cleared = self
            .open(&mut slot)
            .and_then(|opened| clear_rows(&mut opened.connection));
        let generation = match cleared {
            Ok(generation) => {
                if let Some(opened) = slot.as_ref()
                    && let Err(error) = opened
                        .connection
                        .execute_batch("VACUUM")
                        .map_err(db_error)
                        .and_then(|()| forget_cleanup(&opened.connection))
                {
                    eprintln!("could not compact the database: {error}");
                    remnants = Remnants::Traces;
                }
                generation
            }
            Err(error) if error == BUSY => {
                remnants = Remnants::Records;
                slot.as_ref()
                    .and_then(|opened| read_vault(&opened.connection).ok())
                    .map_or(0, |(generation, _)| generation)
            }
            Err(error) => {
                eprintln!("replacing an unusable database: {error}");
                let previous = slot
                    .take()
                    .and_then(|opened| read_vault(&opened.connection).ok())
                    .map_or(0, |(generation, _)| generation);
                let database = files::database_files(&self.locations.database());
                if database.iter().any(|path| files::is_link(path)) {
                    // Without the link nothing would lead to the records in its target.
                    remnants = Remnants::Linked;
                } else if !files::remove_all(&database).is_empty() {
                    remnants = Remnants::Records;
                } else {
                    let connection = &mut self.open(&mut slot)?.connection;
                    let transaction = immediate(connection)?;
                    store_vault(&transaction, previous + 1, None)?;
                    transaction.commit().map_err(db_error)?;
                }
                previous + 1
            }
        };
        let old_places = self
            .locations
            .old_places()
            .flat_map(|place| self.locations.without_current(place))
            .flat_map(|place| files::with_contents(&place))
            .filter(|path| !self.locations.is_current(path))
            .collect::<Vec<_>>();
        let leftovers = files::remove_all(&old_places);
        if let Some(opened) = slot.as_mut() {
            // As after a restart. New files may appear in these places, so the
            // choice to delete is not remembered.
            opened.unimported = self.locations.occupied_old_places();
            opened.leftovers.clear();
            // After these nothing changed there.
            if !matches!(remnants, Remnants::Records | Remnants::Linked) {
                opened.remnants = remnants;
            }
        }
        Ok(Cleaned {
            generation,
            leftovers,
            unimported: Vec::new(),
            remnants,
        })
    }
}
