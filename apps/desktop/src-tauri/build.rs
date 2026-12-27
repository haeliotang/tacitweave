// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
use std::env::var;

fn main() {
    let mut attributes = tauri_build::Attributes::new();
    let is_msvc = var("CARGO_CFG_TARGET_ENV").is_ok_and(|env| env == "msvc");
    if is_msvc {
        // Tauri adds its manifest only to the application. Without one the test
        // program gets an old comctl32.dll and does not start, so the linker adds
        // the same manifest to both.
        let directory = var("CARGO_MANIFEST_DIR").expect("set by cargo");
        let manifest = format!("{directory}\\windows-app-manifest.xml");
        println!("cargo:rerun-if-changed={manifest}");
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{manifest}");
        attributes = attributes
            .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest());
    }
    tauri_build::try_build(attributes).expect("the Tauri build step failed");
}
