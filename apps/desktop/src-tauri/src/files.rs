// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
//! Everything the host does on the file system: private modes, the import of
//! databases left by earlier bundle identifiers, removal of old copies, export.
use crate::storage::{MAX_ENVELOPE_BYTES, db_error};
use rusqlite::{Connection, OpenFlags};
use std::{
    fs::{self, File, OpenOptions},
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    time::Duration,
};

pub const DATABASE_NAME: &str = "tacitweave.db";
const LEGACY_BUNDLE_IDS: &[&str] = &[
    "com.inceptless.familiweave",
    "com.iceptless.familiweave",
    "com.iceptless.tacitweave",
];
const LEGACY_DATABASE_NAMES: &[&str] = &["familiweave.db", DATABASE_NAME];
const DATABASE_SUFFIXES: &[&str] = &["", "-journal", "-wal", "-shm"];

pub struct Locations {
    pub data: PathBuf,
    /// Data directories of earlier bundle identifiers.
    pub legacy_data: Vec<PathBuf>,
    /// WebView storage of those identifiers, which mirrored the records.
    pub legacy_web: Vec<PathBuf>,
}

impl Locations {
    /// `web_parents` are directories that hold one WebView store per bundle identifier.
    pub fn new(data: PathBuf, web_parents: &[PathBuf]) -> Self {
        let siblings = |parent: &Path| {
            LEGACY_BUNDLE_IDS
                .iter()
                .map(|identifier| parent.join(identifier))
                .collect::<Vec<_>>()
        };
        let legacy_data = data.parent().map(siblings).unwrap_or_default();
        let legacy_web = web_parents
            .iter()
            .flat_map(|parent| siblings(parent))
            .filter(|path| !legacy_data.contains(path))
            .collect();
        Self {
            data,
            legacy_data,
            legacy_web,
        }
    }

    pub fn database(&self) -> PathBuf {
        self.data.join(DATABASE_NAME)
    }

    fn migrating(&self) -> PathBuf {
        self.data.join("tacitweave.db.migrating")
    }

    /// Once present, legacy databases are never imported again.
    fn import_marker(&self) -> PathBuf {
        self.data.join("legacy-import-disabled")
    }

    fn exports(&self) -> PathBuf {
        self.data.join("local-files")
    }
}

fn file_error(error: std::io::Error) -> String {
    format!("file_error: {error}")
}

/// Unlike `Path::exists`, this reports broken links and unreadable entries as present.
fn is_present(path: &Path) -> bool {
    !matches!(fs::symlink_metadata(path), Err(error) if error.kind() == ErrorKind::NotFound)
}

fn private_file(options: &mut OpenOptions) -> &mut OpenOptions {
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(options, 0o600);
    options
}

#[cfg(unix)]
fn repair_mode(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return;
    };
    if metadata.is_symlink() || metadata.permissions().mode() & 0o777 == mode {
        return;
    }
    if let Err(error) = fs::set_permissions(path, fs::Permissions::from_mode(mode)) {
        eprintln!("could not restrict {}: {error}", path.display());
    }
}

/// Windows relies on the per-user ACL of the AppData directory.
#[cfg(not(unix))]
fn repair_mode(_path: &Path, _mode: u32) {}

pub fn prepare_directory(locations: &Locations) -> Result<(), String> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(&locations.data).map_err(file_error)?;
    repair_mode(&locations.data, 0o700);
    for suffix in DATABASE_SUFFIXES {
        repair_mode(
            &locations.data.join(format!("{DATABASE_NAME}{suffix}")),
            0o600,
        );
    }
    let exports = locations.exports();
    let is_directory = fs::symlink_metadata(&exports).is_ok_and(|metadata| metadata.is_dir());
    if is_directory {
        repair_mode(&exports, 0o700);
        for entry in fs::read_dir(&exports).into_iter().flatten().flatten() {
            if entry.file_type().is_ok_and(|kind| kind.is_file()) {
                repair_mode(&entry.path(), 0o600);
            }
        }
    }
    Ok(())
}

/// Serialises start-up between app instances. Released when the file is closed, also by a kill.
pub fn startup_lock(locations: &Locations) -> Result<File, String> {
    let file = private_file(OpenOptions::new().create(true).append(true))
        .open(locations.data.join("tacitweave.lock"))
        .map_err(file_error)?;
    file.lock().map_err(file_error)?;
    Ok(file)
}

/// SQLite gives its journal the mode of the database file, so the file is created first.
pub fn create_database_file(path: &Path) -> Result<(), String> {
    private_file(OpenOptions::new().create(true).append(true))
        .open(path)
        .map(drop)
        .map_err(file_error)
}

/// Copies the first legacy database that holds records. The source is kept; it
/// is removed when the vault is created or all data is cleared.
pub fn import_legacy_database(locations: &Locations) -> Result<(), String> {
    if is_present(&locations.database()) || is_present(&locations.import_marker()) {
        return Ok(());
    }
    for directory in &locations.legacy_data {
        for name in LEGACY_DATABASE_NAMES {
            let source = directory.join(name);
            if !is_present(&source) {
                continue;
            }
            let imported = copy_database(&source, &locations.migrating())
                .map_err(|error| format!("legacy_migration_failed: {error}"))?;
            if imported {
                fs::rename(locations.migrating(), locations.database())
                    .and_then(|()| sync_directory(&locations.data))
                    .map_err(|error| format!("legacy_migration_failed: {error}"))?;
                return Ok(());
            }
        }
    }
    Ok(())
}

fn count_state_rows(connection: &Connection) -> Result<i64, String> {
    let exists: bool = connection
        .query_row(
            "SELECT count(*) > 0 FROM sqlite_master WHERE type = 'table' AND name = 'local_state'",
            [],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    if !exists {
        return Ok(0);
    }
    connection
        .query_row("SELECT count(*) FROM local_state", [], |row| row.get(0))
        .map_err(db_error)
}

/// Returns false when the source holds no records.
fn copy_database(source: &Path, target: &Path) -> Result<bool, String> {
    // Read-write, because an interrupted older app may have left a journal to roll back.
    let connection = Connection::open_with_flags(
        source,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(db_error)?;
    connection
        .busy_timeout(Duration::from_secs(5))
        .map_err(db_error)?;
    let expected = count_state_rows(&connection)?;
    if expected == 0 {
        return Ok(false);
    }
    if is_present(target) {
        fs::remove_file(target).map_err(file_error)?;
    }
    create_database_file(target)?;
    connection
        .execute(
            "VACUUM INTO ?1",
            [target.to_str().ok_or("path_not_unicode")?],
        )
        .map_err(db_error)?;
    let copy = Connection::open(target).map_err(db_error)?;
    let integrity: String = copy
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .map_err(db_error)?;
    if integrity != "ok" || count_state_rows(&copy)? != expected {
        return Err("copy_verification_failed".into());
    }
    drop(copy);
    OpenOptions::new()
        .write(true)
        .open(target)
        .and_then(|file| file.sync_all())
        .map_err(file_error)?;
    Ok(true)
}

fn sync_directory(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    File::open(path)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

pub fn disable_legacy_import(locations: &Locations) -> Result<(), String> {
    private_file(OpenOptions::new().create(true).append(true))
        .open(locations.import_marker())
        .and_then(|file| file.sync_all())
        .map_err(file_error)
}

/// Removes one file or directory and returns true when nothing is left. A
/// symbolic link is left alone and reported: its target is not ours to delete.
fn remove(path: &Path) -> bool {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return !is_present(path);
    };
    if metadata.is_symlink() {
        return false;
    }
    let result = if metadata.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    };
    if let Err(error) = result {
        eprintln!("could not remove {}: {error}", path.display());
    }
    !is_present(path)
}

fn describe(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// Removes every plaintext copy outside the current database and returns the
/// paths that are still there. One failure does not stop the others.
pub fn remove_old_copies(locations: &Locations) -> Vec<String> {
    for directory in &locations.legacy_data {
        if fs::symlink_metadata(directory).is_ok_and(|metadata| metadata.is_dir()) {
            // The records go first, in case something else in the directory cannot be removed.
            for name in LEGACY_DATABASE_NAMES {
                for suffix in DATABASE_SUFFIXES {
                    remove(&directory.join(format!("{name}{suffix}")));
                }
            }
        }
    }
    [locations.exports(), locations.migrating()]
        .iter()
        .chain(&locations.legacy_data)
        .chain(&locations.legacy_web)
        .filter(|path| !remove(path))
        .map(|path| describe(path))
        .collect()
}

/// Last resort of an explicit "delete everything" on a database that cannot be used.
pub fn remove_database(locations: &Locations) -> Vec<String> {
    DATABASE_SUFFIXES
        .iter()
        .map(|suffix| locations.data.join(format!("{DATABASE_NAME}{suffix}")))
        .filter(|path| !remove(path))
        .map(|path| describe(&path))
        .collect()
}

fn export_name(name: &str) -> Result<(&str, &str), String> {
    let (stem, extension) = name.rsplit_once('.').ok_or("invalid_export_name")?;
    let valid = name.len() <= 120
        && matches!(extension, "json" | "txt")
        && stem.starts_with(|first: char| first.is_ascii_alphanumeric())
        && stem
            .chars()
            .all(|char| char.is_ascii_alphanumeric() || matches!(char, '-' | '_' | '.'))
        && !name.contains("..")
        && !is_windows_device(stem);
    if valid {
        Ok((stem, extension))
    } else {
        Err("invalid_export_name".into())
    }
}

/// Windows resolves these names to devices whatever the extension.
fn is_windows_device(stem: &str) -> bool {
    let base = stem.split('.').next().unwrap_or(stem).to_ascii_uppercase();
    matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (base.len() == 4
            && (base.starts_with("COM") || base.starts_with("LPT"))
            && base.as_bytes()[3].is_ascii_digit())
}

pub fn write_export(directory: &Path, name: &str, contents: &str) -> Result<PathBuf, String> {
    let (stem, extension) = export_name(name)?;
    if contents.len() > MAX_ENVELOPE_BYTES {
        return Err("payload_too_large".into());
    }
    fs::create_dir_all(directory).map_err(file_error)?;
    for suffix in 0..1000 {
        let path = directory.join(match suffix {
            0 => name.to_string(),
            _ => format!("{stem}-{suffix}.{extension}"),
        });
        let mut file =
            match private_file(OpenOptions::new().write(true).create_new(true)).open(&path) {
                Ok(file) => file,
                Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(file_error(error)),
            };
        let written = file
            .write_all(contents.as_bytes())
            .and_then(|()| file.sync_all());
        drop(file);
        return match written {
            Ok(()) => Ok(path),
            Err(error) => {
                let _ = fs::remove_file(&path);
                Err(file_error(error))
            }
        };
    }
    Err("export_name_exhausted".into())
}
