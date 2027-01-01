// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
mod files;
mod legacy;
mod storage;
#[cfg(test)]
mod tests;

use files::Locations;
use serde::Serialize;
use serde_json::Value;
use std::path::PathBuf;
use storage::{Cleaned, Generation, LoadedState, Store, db_error};
use tauri::{Manager, State};

#[derive(Serialize)]
struct HostInfo {
    platform: String,
    app_version: String,
    app_data_dir: String,
    database_path: String,
    sandbox: String,
    /// Old places that hold files, whether or not they were imported.
    old_places: Vec<String>,
}

#[derive(Serialize)]
struct DbStatus {
    path: String,
    ready: bool,
    tables: i64,
    schema_version: i64,
}

fn locations(app: &tauri::AppHandle) -> tauri::Result<Locations> {
    let mut web_parents = Vec::<PathBuf>::new();
    web_parents.extend(app.path().app_local_data_dir()?.parent().map(Into::into));
    #[cfg(target_os = "macos")]
    web_parents.push(app.path().home_dir()?.join("Library/WebKit"));
    Ok(Locations::new(app.path().app_data_dir()?, &web_parents))
}

#[tauri::command]
fn host_info(app: tauri::AppHandle, store: State<'_, Store>) -> HostInfo {
    HostInfo {
        platform: std::env::consts::OS.to_string(),
        app_version: app.package_info().version.to_string(),
        app_data_dir: store.locations.data.to_string_lossy().into_owned(),
        database_path: store.locations.database().to_string_lossy().into_owned(),
        sandbox: "app-data-api-only".into(),
        old_places: store.locations.occupied_old_places(),
    }
}

// The commands below may wait for another instance or for the disk, so they do
// not run on the main thread.

#[tauri::command(async)]
fn db_status(store: State<'_, Store>) -> Result<DbStatus, String> {
    store.with(|connection| {
        let number = |sql: &str| {
            connection
                .query_row(sql, [], |row| row.get(0))
                .map_err(db_error)
        };
        Ok(DbStatus {
            path: store.locations.database().to_string_lossy().into_owned(),
            ready: true,
            tables: number("SELECT count(*) FROM sqlite_master WHERE type = 'table'")?,
            schema_version: number(
                "SELECT CAST(value AS INTEGER) FROM local_meta WHERE key = 'schema_version'",
            )?,
        })
    })
}

#[tauri::command(async)]
fn load_state(store: State<'_, Store>) -> Result<LoadedState, String> {
    store.load()
}

#[tauri::command(async)]
fn commit_plain(
    store: State<'_, Store>,
    expected_generation: i64,
    snapshot: Value,
    leave_vault: Option<bool>,
    resolve_conflict: Option<bool>,
) -> Result<Generation, String> {
    store.commit_plain(
        expected_generation,
        &snapshot,
        leave_vault.unwrap_or(false),
        resolve_conflict.unwrap_or(false),
    )
}

#[tauri::command(async)]
fn commit_vault(
    store: State<'_, Store>,
    expected_generation: i64,
    envelope: String,
    resolve_conflict: Option<bool>,
) -> Result<Cleaned, String> {
    store.commit_vault(
        expected_generation,
        &envelope,
        resolve_conflict.unwrap_or(false),
    )
}

#[tauri::command(async)]
fn clear_state(store: State<'_, Store>) -> Result<Cleaned, String> {
    store.clear()
}

#[tauri::command(async)]
fn write_export(app: tauri::AppHandle, name: String, contents: String) -> Result<String, String> {
    let directory = app
        .path()
        .download_dir()
        .map_err(|_| "download_dir_unavailable")?;
    files::write_export(&directory, &name, &contents)
        .map(|path| path.to_string_lossy().into_owned())
}

/// The page decides when: only it knows whether an old copy is still in localStorage.
#[tauri::command]
fn clear_web_data(window: tauri::WebviewWindow) -> Result<(), String> {
    window
        .clear_all_browsing_data()
        .map_err(|error| format!("web_data_not_cleared: {error}"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let store = Store::new(locations(app.handle())?);
            // The window still opens: load_state repeats the attempt and reports the error.
            if let Err(error) = store.with(|_| Ok(())) {
                eprintln!("could not open the database: {error}");
            }
            app.manage(store);

            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            host_info,
            db_status,
            load_state,
            commit_plain,
            commit_vault,
            clear_state,
            write_export,
            clear_web_data
        ])
        .run(tauri::generate_context!())
        .expect("error while running Tacitweave");
}
