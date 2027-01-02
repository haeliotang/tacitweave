// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
//! Everything the host does on the file system: private modes, removal of old
//! copies, export.
use std::{
    fs::{self, File, OpenOptions},
    io::{ErrorKind, Write},
    iter,
    path::{Path, PathBuf},
};

pub const DATABASE_NAME: &str = "tacitweave.db";
const LEGACY_BUNDLE_IDS: &[&str] = &[
    "com.inceptless.familiweave",
    "com.iceptless.familiweave",
    "com.iceptless.tacitweave",
];
pub const LEGACY_DATABASE_NAMES: [&str; 2] = ["familiweave.db", DATABASE_NAME];
const LOCK_NAME: &str = "tacitweave.lock";
const IMPORT_MARKER_NAME: &str = "legacy-import-disabled";
const DATABASE_SUFFIXES: &[&str] = &["", "-journal", "-wal", "-shm"];
/// A raw export can hold a full vault, a second one with unsaved changes, and
/// old copies. The same limit as `maxImportBytes`.
pub const MAX_EXPORT_BYTES: usize = 128 * 1024 * 1024;

pub struct Locations {
    pub data: PathBuf,
    /// Data directories of earlier bundle identifiers.
    pub legacy_data: Vec<PathBuf>,
    /// WebView storage of those identifiers. It can hold records that never
    /// reached the database: v0.1.x ignored a failed database write.
    pub legacy_web: Vec<PathBuf>,
    /// Files that v0.1.x wrote beside the current database, such as exports.
    pub exports: PathBuf,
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
            exports: data.join("local-files"),
            data,
            legacy_data,
            legacy_web,
        }
    }

    pub fn database(&self) -> PathBuf {
        self.data.join(DATABASE_NAME)
    }

    /// Once present, legacy databases are never imported again.
    fn import_marker(&self) -> PathBuf {
        self.data.join(IMPORT_MARKER_NAME)
    }

    /// Old places whose content is never compared with the current database.
    pub fn uncompared(&self) -> impl Iterator<Item = &PathBuf> {
        iter::once(&self.exports).chain(&self.legacy_web)
    }

    pub fn old_places(&self) -> impl Iterator<Item = &PathBuf> {
        self.uncompared().chain(&self.legacy_data)
    }

    /// Whether this is a file of the current database, a link to one, or a
    /// directory that holds one. People link the old and the new location so that
    /// both apps share a database. Such a path is not an old copy: it must never
    /// be deleted as one, nor named to the user as something to delete.
    pub fn is_current(&self, path: &Path) -> bool {
        let data = resolve(&self.data);
        let path = resolve(path);
        database_files(&resolve(&self.database()))
            .into_iter()
            .chain([data.join(LOCK_NAME), data.join(IMPORT_MARKER_NAME)])
            .any(|file| file.starts_with(&path))
    }

    /// An old place, or only its other entries if it also holds the current database.
    pub fn without_current(&self, place: &Path) -> Vec<PathBuf> {
        if !self.is_current(place) {
            return vec![place.to_path_buf()];
        }
        let mut entries = with_contents(place);
        entries.retain(|entry| !self.is_current(entry));
        entries
    }

    /// Links to the current database inside an old place.
    pub fn current_links(&self, place: &Path) -> Vec<PathBuf> {
        let mut entries = with_contents(place);
        entries.retain(|entry| is_link(entry) && self.is_current(entry));
        entries
    }

    /// Every old place that holds a file, for the user to copy or to delete. It
    /// does not need the database, so it also works after a failed import.
    pub fn occupied_old_places(&self) -> Vec<String> {
        self.old_places()
            .flat_map(|place| self.without_current(place))
            .filter(|place| holds_files(place, &self.current_links(place)))
            .map(|place| describe(&place))
            .collect()
    }
}

fn file_error(error: std::io::Error) -> String {
    format!("file_error: {error}")
}

/// Unlike `Path::exists`, this reports broken links and unreadable entries as present.
pub fn is_present(path: &Path) -> bool {
    !matches!(fs::symlink_metadata(path), Err(error) if error.kind() == ErrorKind::NotFound)
}

/// The path without links. The file itself may be missing.
fn resolve(path: &Path) -> PathBuf {
    fs::canonicalize(path)
        .or_else(|error| match (path.parent(), path.file_name()) {
            (Some(parent), Some(name)) => fs::canonicalize(parent).map(|parent| parent.join(name)),
            _ => Err(error),
        })
        .unwrap_or_else(|_| path.to_path_buf())
}

pub fn is_link(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_symlink())
}

/// Whether there is anything but directories and `known` files. What cannot be
/// read counts as a file, and so does a link.
pub fn holds_files(path: &Path, known: &[PathBuf]) -> bool {
    if known.iter().any(|file| file == path) || !is_present(path) {
        return false;
    }
    if !fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_dir()) {
        return true;
    }
    fs::read_dir(path).map_or(true, |mut entries| {
        entries.any(|entry| entry.map_or(true, |entry| holds_files(&entry.path(), known)))
    })
}

/// A database with its journal files.
pub fn database_files(database: &Path) -> Vec<PathBuf> {
    DATABASE_SUFFIXES
        .iter()
        .map(|suffix| {
            let mut path = database.as_os_str().to_owned();
            path.push(suffix);
            path.into()
        })
        .collect()
}

/// The entries of a directory, then the directory. A link is not followed.
pub fn with_contents(directory: &Path) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if !is_link(directory) {
        let entries = fs::read_dir(directory).into_iter().flatten().flatten();
        paths.extend(entries.map(|entry| entry.path()));
    }
    paths.push(directory.to_path_buf());
    paths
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
    for path in database_files(&locations.database()) {
        repair_mode(&path, 0o600);
    }
    let exports = &locations.exports;
    let is_directory = fs::symlink_metadata(exports).is_ok_and(|metadata| metadata.is_dir());
    if is_directory {
        repair_mode(exports, 0o700);
        for entry in fs::read_dir(exports).into_iter().flatten().flatten() {
            if entry.file_type().is_ok_and(|kind| kind.is_file()) {
                repair_mode(&entry.path(), 0o600);
            }
        }
    }
    Ok(())
}

/// Serialises start-up between app instances. Released when the file is closed, also by a kill.
pub fn startup_lock(locations: &Locations) -> Result<File, String> {
    // Windows does not lock a file that is open only for appending.
    let file = private_file(OpenOptions::new().create(true).read(true).append(true))
        .open(locations.data.join(LOCK_NAME))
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

pub fn is_legacy_import_disabled(locations: &Locations) -> bool {
    is_present(&locations.import_marker())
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

pub fn describe(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// Removes the paths and returns those that are still there, a link as its target.
/// A directory stays while an earlier path inside it does. One failure does not
/// stop the others.
pub fn remove_all(paths: &[PathBuf]) -> Vec<String> {
    remaining(paths, remove)
}

/// The same report without removing anything.
pub fn still_there(paths: &[PathBuf]) -> Vec<String> {
    remaining(paths, |path| !is_present(path))
}

fn remaining(paths: &[PathBuf], is_gone: impl Fn(&Path) -> bool) -> Vec<String> {
    let mut left = Vec::<&PathBuf>::new();
    for path in paths {
        if !left.iter().any(|inner| inner.starts_with(path)) && !is_gone(path) {
            left.push(path);
        }
    }
    left.into_iter()
        .map(|path| match fs::canonicalize(path) {
            Ok(target) if is_link(path) => describe(&target),
            _ => describe(path),
        })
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
    if contents.len() > MAX_EXPORT_BYTES {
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
