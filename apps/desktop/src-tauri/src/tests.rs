// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
use crate::{
    files::{self, Locations, MAX_EXPORT_BYTES},
    storage::{
        Cleaned, LoadedState, MAX_ENVELOPE_BYTES, MAX_PLAINTEXT_BYTES, Mode, Remnants, Store,
    },
};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicU32, Ordering},
    time::{Duration, Instant},
};

const LEGACY: &str = r#"{"version":"encrypted-local-state-v1","iterations":120000,"salt":"c3ludGhldGlj","iv":"c3ludGhldGlj","ciphertext":"c3ludGhldGlj"}"#;
const PLAIN_KEYS: [&str; 7] = [
    "motifs",
    "relationships",
    "field",
    "signals",
    "captures",
    "symbolic_sessions",
    "experience_spaces",
];

/// With one kind of separator, as the host writes paths. Tests join with `/`.
fn native(path: PathBuf) -> PathBuf {
    path.components().collect()
}

/// A private directory tree that is removed at the end of the test.
struct Sandbox(PathBuf);

impl Sandbox {
    fn new() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let root = std::env::temp_dir().join(format!(
            "tacitweave-host-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&root).unwrap();
        Self(root)
    }

    fn at(&self, path: &str) -> PathBuf {
        native(self.0.join(path))
    }

    fn data(&self) -> PathBuf {
        self.at("support/com.inceptless.tacitweave")
    }

    fn legacy(&self) -> PathBuf {
        self.at("support/com.inceptless.familiweave")
    }

    fn web(&self) -> PathBuf {
        self.at("webkit/com.inceptless.familiweave")
    }

    fn store(&self) -> Store {
        store_at(&self.0)
    }

    /// A second connection that stands for another program or an older version.
    fn raw(&self) -> Connection {
        Connection::open(self.data().join("tacitweave.db")).unwrap()
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn store_at(root: &Path) -> Store {
    Store::new(Locations::new(
        native(root.join("support/com.inceptless.tacitweave")),
        &[root.join("support"), root.join("webkit")],
    ))
}

fn envelope(vault: &str, epoch: u64, revision: u64) -> String {
    json!({ "format": "tacitweave-envelope", "version": 2, "suite": "synthetic", "purpose": "local-vault", "vaultId": vault, "keyEpoch": epoch, "revision": revision, "slots": [], "payload": { "iv": "", "ciphertext": "" } }).to_string()
}

fn snapshot(name: &str) -> Value {
    json!({
        "motifs": [{ "name": name }],
        "relationships": [],
        "field": { "version": "field-layout-v1", "positions": { "motif:a": { "x": 0.2, "y": 0.4 } }, "links": [] },
        "signals": [],
        "captures": [{ "captureId": "capture-1" }],
        "symbolicSessions": [{ "id": "session-1" }],
        "spaces": [{ "id": "space-1" }]
    })
}

/// The statements v0.1.5 runs at start-up and for one save.
fn v015_save(connection: &Connection, name: &str) {
    connection
        .execute_batch(
            "CREATE TABLE IF NOT EXISTS local_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
             CREATE TABLE IF NOT EXISTS local_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
             INSERT INTO local_meta (key, value) VALUES ('schema_version', '2') ON CONFLICT(key) DO UPDATE SET value = excluded.value;
             DELETE FROM local_state WHERE key = 'encrypted';",
        )
        .unwrap();
    for key in PLAIN_KEYS {
        let value = match key {
            "motifs" => json!([{ "name": name }]).to_string(),
            "field" => {
                json!({ "version": "field-layout-v1", "positions": {}, "links": [] }).to_string()
            }
            _ => "[]".into(),
        };
        put(connection, key, &value);
    }
}

fn put(connection: &Connection, key: &str, value: &str) {
    connection
        .execute("INSERT INTO local_state (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value", (key, value))
        .unwrap();
}

/// Every stored value except time stamps.
fn dump(connection: &Connection) -> Vec<String> {
    let mut statement = connection
        .prepare(
            "SELECT 'state|' || key || '|' || value FROM local_state
             UNION ALL SELECT 'meta|' || key || '|' || value FROM local_meta
             UNION ALL SELECT 'vault|' || generation || '|' || coalesce(envelope, 'null') FROM vault_state
             ORDER BY 1",
        )
        .unwrap();
    statement
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

fn clean(result: Cleaned) -> i64 {
    assert_eq!(result.leftovers, Vec::<String>::new());
    assert_eq!(result.remnants, Remnants::None);
    result.generation
}

#[test]
fn moves_through_every_mode() {
    let sandbox = Sandbox::new();
    let store = sandbox.store();
    let state = store.load().unwrap();
    assert_eq!((state.generation, state.mode), (0, Mode::Empty));
    assert!(state.snapshot.is_none() && state.envelope.is_none());

    store.commit_plain(0, &snapshot("a"), false, false).unwrap();
    // Reopened from the file, as after a restart.
    let state = sandbox.store().load().unwrap();
    assert_eq!((state.generation, state.mode), (1, Mode::Plain));
    assert_eq!(state.snapshot, Some(snapshot("a")));
    assert!(state.unreadable_keys.is_empty());

    let first = envelope("v", 1, 1);
    assert_eq!(clean(store.commit_vault(1, &first, false).unwrap()), 2);
    let state = sandbox.store().load().unwrap();
    assert_eq!((state.generation, state.mode), (2, Mode::Vault));
    assert_eq!(state.envelope, Some(first));
    assert!(state.snapshot.is_none());

    let before = dump(&sandbox.raw());
    let error = store.commit_plain(2, &snapshot("b"), false, false);
    assert_eq!(error.unwrap_err(), "vault_present");
    assert_eq!(dump(&sandbox.raw()), before);

    store.commit_plain(2, &snapshot("b"), true, false).unwrap();
    let state = sandbox.store().load().unwrap();
    assert_eq!((state.generation, state.mode), (3, Mode::Plain));
    assert!(state.envelope.is_none());

    assert_eq!(clean(store.clear().unwrap()), 4);
    let state = sandbox.store().load().unwrap();
    assert_eq!((state.generation, state.mode), (4, Mode::Empty));
}

#[test]
fn serialises_the_documented_field_names() {
    let sandbox = Sandbox::new();
    let store = sandbox.store();
    let raw = sandbox.data();
    store.load().unwrap();
    put(
        &Connection::open(raw.join("tacitweave.db")).unwrap(),
        "encrypted",
        LEGACY,
    );
    assert_eq!(
        serde_json::to_value(store.load().unwrap()).unwrap(),
        json!({ "generation": 0, "mode": "legacy-encrypted", "snapshot": null, "envelope": null, "legacyEncrypted": LEGACY, "unreadableKeys": [], "unreadableRows": [], "unimported": [], "leftovers": [], "remnants": "none" })
    );
}

#[test]
fn stale_generations_are_refused() {
    let sandbox = Sandbox::new();
    let store = sandbox.store();
    store.commit_plain(0, &snapshot("a"), false, false).unwrap();
    let before = dump(&sandbox.raw());
    for stale in [-1, 0, 2, i64::MAX] {
        assert_eq!(
            store
                .commit_plain(stale, &snapshot("b"), true, true)
                .unwrap_err(),
            "generation_conflict"
        );
        assert_eq!(
            store
                .commit_vault(stale, &envelope("v", 1, 1), true)
                .unwrap_err(),
            "generation_conflict"
        );
    }
    assert_eq!(dump(&sandbox.raw()), before);
}

#[test]
fn revision_and_key_epoch_cannot_go_back() {
    let sandbox = Sandbox::new();
    let store = sandbox.store();
    store.commit_vault(0, &envelope("v", 2, 5), false).unwrap();
    for (epoch, revision) in [(2, 5), (2, 4), (1, 6), (3, 5)] {
        assert_eq!(
            store
                .commit_vault(1, &envelope("v", epoch, revision), true)
                .unwrap_err(),
            "revision_rollback"
        );
    }
    store.commit_vault(1, &envelope("v", 2, 6), false).unwrap();
    store.commit_vault(2, &envelope("v", 3, 7), false).unwrap();
}

#[test]
fn malformed_input_is_refused_without_a_change() {
    let sandbox = Sandbox::new();
    let store = sandbox.store();
    store.commit_plain(0, &snapshot("a"), false, false).unwrap();
    let before = dump(&sandbox.raw());
    let valid = envelope("v", 1, 1);
    for bad in [
        String::new(),
        "null".into(),
        "[]".into(),
        valid[..valid.len() - 1].to_string(),
        valid.replace("\"version\":2", "\"version\":3"),
        valid.replace("\"version\":2", "\"version\":2.5"),
        valid.replace("\"version\":2", "\"version\":\"2\""),
        valid.replace("tacitweave-envelope", "tacitweave-envelopes"),
        valid.replace("\"revision\":1", "\"revision\":0"),
        valid.replace("\"revision\":1", "\"revision\":-1"),
        valid.replace("\"revision\":1", "\"revision\":9007199254740992"),
        valid.replace("\"revision\":1", "\"revision\":1,\"revision\":2"),
        valid.replace("\"keyEpoch\":1,", ""),
        valid.replace("\"vaultId\":\"v\"", "\"vaultId\":\"\""),
    ] {
        assert_eq!(
            store.commit_vault(1, &bad, false).unwrap_err(),
            "invalid_envelope",
            "{bad}"
        );
    }
    for (bad, error) in [
        (json!({ "motifs": [] }), "invalid_relationships"),
        (
            json!({ "motifs": {}, "relationships": [] }),
            "invalid_motifs",
        ),
        (
            json!({ "motifs": [], "relationships": [], "field": { "version": "nope" } }),
            "invalid_field",
        ),
        (
            json!({ "motifs": [], "relationships": [], "spaces": null }),
            "invalid_experience_spaces",
        ),
        (json!(null), "invalid_motifs"),
    ] {
        assert_eq!(
            store.commit_plain(1, &bad, false, false).unwrap_err(),
            error
        );
    }
    assert_eq!(dump(&sandbox.raw()), before);
}

#[test]
fn size_limits_are_named_errors() {
    let sandbox = Sandbox::new();
    let store = sandbox.store();
    let with_ciphertext = |length: usize| {
        envelope("v", 1, 1).replace(
            "\"ciphertext\":\"\"",
            &format!("\"ciphertext\":\"{}\"", "A".repeat(length)),
        )
    };
    let oversize = with_ciphertext(MAX_ENVELOPE_BYTES);
    assert_eq!(
        store.commit_vault(0, &oversize, false).unwrap_err(),
        "payload_too_large"
    );
    let large = json!({ "motifs": ["a".repeat(MAX_PLAINTEXT_BYTES)], "relationships": [] });
    assert_eq!(
        store.commit_plain(0, &large, false, false).unwrap_err(),
        "payload_too_large"
    );
    assert_eq!(store.load().unwrap().mode, Mode::Empty);
    // The largest payload that the frontend policy allows is accepted.
    let largest = with_ciphertext((MAX_PLAINTEXT_BYTES + 16).div_ceil(3) * 4);
    store.commit_vault(0, &largest, false).unwrap();
    assert_eq!(store.load().unwrap().envelope, Some(largest));
}

#[test]
fn ciphertext_that_is_not_understood_is_preserved() {
    let future = envelope("v", 1, 1).replace("\"version\":2", "\"version\":3");
    for stored in [future.as_str(), "not json", "{}", ""] {
        let sandbox = Sandbox::new();
        let store = sandbox.store();
        store.load().unwrap();
        sandbox
            .raw()
            .execute("UPDATE vault_state SET envelope = ?1", [stored])
            .unwrap();
        let before = dump(&sandbox.raw());
        assert_eq!(
            store
                .commit_vault(0, &envelope("v", 9, 9), true)
                .unwrap_err(),
            "unsupported_envelope"
        );
        assert_eq!(
            store
                .commit_plain(0, &snapshot("a"), true, true)
                .unwrap_err(),
            "unsupported_envelope"
        );
        assert_eq!(dump(&sandbox.raw()), before);
        // The raw text still reaches the user, also after a restart.
        let state = sandbox.store().load().unwrap();
        assert_eq!(
            (state.mode, state.envelope.as_deref()),
            (Mode::Vault, Some(stored))
        );
        clean(store.clear().unwrap());
        assert_eq!(store.load().unwrap().mode, Mode::Empty);
    }
    for stored in [r#"{"version":"encrypted-local-state-v9"}"#, "not json"] {
        let sandbox = Sandbox::new();
        let store = sandbox.store();
        store.load().unwrap();
        put(&sandbox.raw(), "encrypted", stored);
        assert_eq!(
            store
                .commit_vault(0, &envelope("v", 1, 1), true)
                .unwrap_err(),
            "unsupported_envelope"
        );
        assert_eq!(
            store
                .commit_plain(0, &snapshot("a"), true, true)
                .unwrap_err(),
            "unsupported_envelope"
        );
        assert_eq!(
            store.load().unwrap().legacy_encrypted.as_deref(),
            Some(stored)
        );
    }
}

#[test]
fn v015_rows_are_read_and_converted() {
    let sandbox = Sandbox::new();
    fs::create_dir_all(sandbox.data()).unwrap();
    v015_save(&sandbox.raw(), "old");
    let store = sandbox.store();
    let state = store.load().unwrap();
    assert_eq!((state.generation, state.mode), (0, Mode::Plain));
    assert_eq!(state.snapshot.unwrap()["motifs"][0]["name"], "old");

    // A crash of v0.1.5 while it turned the lock on leaves both; the ciphertext is newer.
    put(&sandbox.raw(), "encrypted", LEGACY);
    let state = store.load().unwrap();
    assert_eq!(state.mode, Mode::LegacyEncrypted);
    assert_eq!(state.legacy_encrypted.as_deref(), Some(LEGACY));
    assert!(state.snapshot.is_some());

    assert_eq!(
        store
            .commit_plain(0, &snapshot("a"), false, false)
            .unwrap_err(),
        "vault_present"
    );
    clean(store.commit_vault(0, &envelope("v", 1, 1), false).unwrap());
    let state = store.load().unwrap();
    assert_eq!(state.mode, Mode::Vault);
    assert!(state.legacy_encrypted.is_none());
}

#[test]
fn leaving_legacy_encryption_removes_the_ciphertext() {
    let sandbox = Sandbox::new();
    let store = sandbox.store();
    store.load().unwrap();
    put(&sandbox.raw(), "encrypted", LEGACY);
    store.commit_plain(0, &snapshot("a"), true, false).unwrap();
    let state = store.load().unwrap();
    assert_eq!(state.mode, Mode::Plain);
    assert!(state.legacy_encrypted.is_none());
}

#[test]
fn running_v015_after_the_vault_is_a_conflict_not_a_loss() {
    let sandbox = Sandbox::new();
    let store = sandbox.store();
    let stored = envelope("v", 1, 1);
    store.commit_vault(0, &stored, false).unwrap();
    v015_save(&sandbox.raw(), "written by the old version");

    let store = sandbox.store();
    let state = store.load().unwrap();
    assert_eq!((state.generation, state.mode), (1, Mode::Conflict));
    assert_eq!(state.envelope.as_deref(), Some(stored.as_str()));
    assert_eq!(
        state.snapshot.unwrap()["motifs"][0]["name"],
        "written by the old version"
    );
    let before = dump(&sandbox.raw());
    let next = envelope("v", 1, 2);
    assert_eq!(
        store.commit_vault(1, &next, false).unwrap_err(),
        "state_conflict"
    );
    assert_eq!(
        store
            .commit_plain(1, &snapshot("a"), true, false)
            .unwrap_err(),
        "state_conflict"
    );
    assert_eq!(dump(&sandbox.raw()), before);
    clean(store.commit_vault(1, &next, true).unwrap());
    assert_eq!(store.load().unwrap().mode, Mode::Vault);

    // The old version can also leave its own ciphertext behind.
    put(&sandbox.raw(), "encrypted", LEGACY);
    let state = store.load().unwrap();
    assert_eq!(state.mode, Mode::Conflict);
    assert_eq!(state.legacy_encrypted.as_deref(), Some(LEGACY));
}

#[test]
fn entering_the_vault_deletes_unknown_rows_and_their_bytes() {
    let sandbox = Sandbox::new();
    let store = sandbox.store();
    let marker = "synthetic-plaintext-marker";
    store
        .commit_plain(0, &snapshot(&marker.repeat(500)), false, false)
        .unwrap();
    put(
        &sandbox.raw(),
        "from_another_version",
        &json!([marker]).to_string(),
    );
    let contains = || {
        fs::read_dir(sandbox.data()).unwrap().any(|entry| {
            let bytes = fs::read(entry.unwrap().path()).unwrap();
            bytes
                .windows(marker.len())
                .any(|window| window == marker.as_bytes())
        })
    };
    assert!(contains());
    assert_eq!(
        store.load().unwrap().unreadable_keys,
        ["from_another_version"]
    );
    clean(store.commit_vault(1, &envelope("v", 1, 1), false).unwrap());
    assert!(!contains());
    assert!(
        !dump(&sandbox.raw())
            .iter()
            .any(|row| row.starts_with("state|"))
    );
}

/// Payload from RUSTSEC-2026-0650: each layer restarts the parser's depth limit.
fn nested_raw_values(layers: usize) -> String {
    let mut nested = "1".to_string();
    for _ in 0..layers {
        let text = format!("{}{nested}{}", "[".repeat(120), "]".repeat(120))
            .replace('\\', "\\u005c")
            .replace('"', "\\u0022");
        nested = format!(r#"{{"$serde_json::private::RawValue":"{text}"}}"#);
    }
    nested
}

#[test]
fn hostile_json_is_an_error_not_a_crash() {
    let sandbox = Sandbox::new();
    let store = sandbox.store();
    store.commit_plain(0, &snapshot("a"), false, false).unwrap();
    let deep = format!("{}{}", "[".repeat(1_000_000), "]".repeat(1_000_000));
    let raw_values = nested_raw_values(400);
    for hostile in [&deep, &raw_values] {
        assert_eq!(
            store.commit_vault(1, hostile, false).unwrap_err(),
            "invalid_envelope"
        );
        assert_eq!(store.load().unwrap().mode, Mode::Plain);
    }
    let inside =
        |value: &str| envelope("v", 1, 1).replace("\"slots\":[]", &format!("\"slots\":{value}"));
    let broken = [deep.as_str(), &raw_values, "{", "", "null", "\"text\""];
    for (key, value) in PLAIN_KEYS.iter().zip(broken) {
        put(&sandbox.raw(), key, value);
    }
    sandbox
        .raw()
        .execute(
            "UPDATE local_state SET value = x'ff' WHERE key = 'experience_spaces'",
            [],
        )
        .unwrap();
    let state = store.load().unwrap();
    let raw_text = |key: &str| {
        let row = state.unreadable_rows.iter().find(|row| row.key == key);
        row.map(|row| (row.encoding, row.value.as_str())).unwrap()
    };
    assert_eq!(raw_text("motifs"), ("text", deep.as_str()));
    assert_eq!(raw_text("experience_spaces"), ("hex", "ff"));
    let mut keys = state.unreadable_keys;
    keys.sort();
    let mut expected = PLAIN_KEYS;
    expected.sort();
    assert_eq!(keys, expected);
    // Well-formed JSON in a field that the host does not read is the frontend's concern.
    store.commit_vault(1, &inside(&raw_values), false).unwrap();
    let inside = inside(&deep).replace("\"revision\":1", "\"revision\":2");
    store.commit_vault(2, &inside, false).unwrap();
    assert_eq!(sandbox.store().load().unwrap().envelope, Some(inside));
}

type Transition = fn(&Store) -> Result<(), String>;

/// Runs a transition once per trigger; each trigger makes one statement fail.
fn fail_every_statement(prepare: fn(&Sandbox, &Store), transition: Transition, minimum: usize) {
    let mut points = Vec::new();
    for moment in ["BEFORE", "AFTER"] {
        for operation in ["INSERT", "UPDATE", "DELETE"] {
            for key in PLAIN_KEYS.iter().chain(&["encrypted", "unknown"]) {
                let row = if operation == "DELETE" { "OLD" } else { "NEW" };
                points.push(format!(
                    "{moment} {operation} ON local_state WHEN {row}.key = '{key}'"
                ));
            }
            points.push(format!("{moment} {operation} ON local_meta"));
            points.push(format!("{moment} {operation} ON vault_state"));
        }
    }
    let mut fired = 0;
    for point in points {
        let sandbox = Sandbox::new();
        let store = sandbox.store();
        store.load().unwrap();
        prepare(&sandbox, &store);
        let raw = sandbox.raw();
        raw.execute_batch(&format!(
            "CREATE TRIGGER fault {point} BEGIN SELECT RAISE(ABORT, 'synthetic fault'); END"
        ))
        .unwrap();
        let before = dump(&raw);
        // A fault in the clean-up that follows the commit is not an error of the transition.
        if transition(&store).is_err() {
            fired += 1;
            assert_eq!(dump(&raw), before, "{point}");
            raw.execute_batch("DROP TRIGGER fault").unwrap();
            transition(&store).unwrap_or_else(|error| panic!("{point}: {error}"));
        }
    }
    assert!(
        fired >= minimum,
        "only {fired} faults reached the transition"
    );
}

#[test]
fn a_fault_at_any_statement_changes_nothing() {
    let plain = |sandbox: &Sandbox, _: &Store| v015_save(&sandbox.raw(), "a");
    fail_every_statement(
        |sandbox, _| {
            v015_save(&sandbox.raw(), "a");
            put(&sandbox.raw(), "encrypted", LEGACY);
            put(&sandbox.raw(), "unknown", "[]");
        },
        |store| store.commit_vault(0, &envelope("v", 1, 1), false).map(drop),
        22, // nine rows, the clean-up mark and the envelope, before and after
    );
    fail_every_statement(
        plain,
        |store| {
            store
                .commit_plain(0, &snapshot("b"), false, false)
                .map(drop)
        },
        16,
    );
    fail_every_statement(
        |_, store| {
            store.commit_vault(0, &envelope("v", 1, 1), false).unwrap();
        },
        |store| store.commit_plain(1, &snapshot("b"), true, false).map(drop),
        16,
    );
    fail_every_statement(
        |sandbox, _| put(&sandbox.raw(), "encrypted", LEGACY),
        |store| store.commit_plain(0, &snapshot("b"), true, false).map(drop),
        18,
    );
}

#[test]
fn a_failed_commit_statement_rolls_back() {
    let sandbox = Sandbox::new();
    let store = sandbox.store();
    store.commit_plain(0, &snapshot("a"), false, false).unwrap();
    store
        .with(|connection| {
            connection.busy_timeout(Duration::from_millis(50)).unwrap();
            Ok(())
        })
        .unwrap();
    let before = dump(&sandbox.raw());
    // A reader lets the writes happen but not the final COMMIT.
    let reader = sandbox.raw();
    reader
        .execute_batch("BEGIN; SELECT count(*) FROM local_state;")
        .unwrap();
    assert_eq!(
        store
            .commit_vault(1, &envelope("v", 1, 1), false)
            .unwrap_err(),
        "database_busy"
    );
    reader.execute_batch("COMMIT").unwrap();
    assert_eq!(dump(&sandbox.raw()), before);
    store.commit_vault(1, &envelope("v", 1, 1), false).unwrap();
}

#[test]
fn concurrent_instances_never_overwrite_each_other() {
    const INSTANCES: usize = 4;
    const COMMITS: usize = 12;
    let sandbox = Sandbox::new();
    std::thread::scope(|scope| {
        for _ in 0..INSTANCES {
            scope.spawn(|| {
                // Also exercises simultaneous first starts.
                let store = sandbox.store();
                for _ in 0..COMMITS {
                    loop {
                        let state = store.load().unwrap();
                        let count = state
                            .snapshot
                            .map_or(0, |snapshot| snapshot["motifs"].as_array().unwrap().len());
                        let next = json!({ "motifs": vec![0; count + 1], "relationships": [] });
                        match store.commit_plain(state.generation, &next, false, false) {
                            Ok(_) => break,
                            Err(error) => assert!(
                                error == "generation_conflict" || error == "database_busy",
                                "{error}"
                            ),
                        }
                    }
                }
            });
        }
    });
    let state = sandbox.store().load().unwrap();
    assert_eq!(state.generation as usize, INSTANCES * COMMITS);
    assert_eq!(
        state.snapshot.unwrap()["motifs"].as_array().unwrap().len(),
        INSTANCES * COMMITS
    );
}

const CHILD_ROOT: &str = "TACITWEAVE_TEST_CHILD_ROOT";

/// Not a test by itself: the process that `a_killed_process_leaves_one_whole_state` kills.
#[test]
fn child_process_that_commits_until_killed() {
    let Some(root) = std::env::var_os(CHILD_ROOT) else {
        return;
    };
    let store = store_at(Path::new(&root));
    let mut state = store.load().unwrap();
    let filler = "A".repeat(1_500_000);
    loop {
        let generation = state.generation;
        let revision = generation as u64 + 1;
        if state.mode == Mode::Vault {
            let plain = json!({ "motifs": [revision, filler], "relationships": [revision], "signals": [revision] });
            store.commit_plain(generation, &plain, true, false).unwrap();
        } else {
            let sealed = envelope("v", 1, revision).replace(
                "\"ciphertext\":\"\"",
                &format!("\"ciphertext\":\"{filler}\""),
            );
            store.commit_vault(generation, &sealed, false).unwrap();
        }
        state = store.load().unwrap();
        println!("\ncommitted");
    }
}

#[test]
fn a_killed_process_leaves_one_whole_state() {
    let sandbox = Sandbox::new();
    let store = sandbox.store();
    store
        .commit_plain(
            0,
            &json!({ "motifs": [1], "relationships": [1], "signals": [1] }),
            false,
            false,
        )
        .unwrap();
    drop(store);
    let (mut last, mut hot_journals) = (1, 0);
    for round in 0..24u64 {
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "tests::child_process_that_commits_until_killed",
                "--nocapture",
            ])
            .env(CHILD_ROOT, &sandbox.0)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        assert!(lines.any(|line| line.unwrap() == "committed"));
        std::thread::sleep(Duration::from_millis(round * 53 % 160));
        child.kill().unwrap();
        child.wait().unwrap();
        hot_journals += u32::from(sandbox.data().join("tacitweave.db-journal").exists());

        let state = sandbox.store().load().unwrap();
        assert!(state.generation >= last);
        last = state.generation;
        match state.mode {
            Mode::Vault => {
                let sealed: Value = serde_json::from_str(&state.envelope.unwrap()).unwrap();
                assert_eq!(sealed["revision"], state.generation);
            }
            Mode::Plain => {
                let plain = state.snapshot.unwrap();
                for key in ["motifs", "relationships", "signals"] {
                    assert_eq!(plain[key][0], state.generation, "{key}");
                }
            }
            mode => panic!("a killed commit left {mode:?}"),
        }
        let integrity: String = sandbox
            .raw()
            .query_row("PRAGMA integrity_check", [], |row| row.get(0))
            .unwrap();
        assert_eq!(integrity, "ok");
    }
    assert!(last > 24, "the child committed too rarely: {last}");
    println!("last generation {last}, killed with a hot journal {hot_journals} times");
}

fn write_file(path: PathBuf, text: &str) -> PathBuf {
    let path = native(path);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, text).unwrap();
    path
}

fn text(path: &Path) -> String {
    path.to_str().unwrap().to_string()
}

fn write_legacy(sandbox: &Sandbox) {
    fs::create_dir_all(sandbox.legacy()).unwrap();
    v015_save(
        &Connection::open(sandbox.legacy().join("familiweave.db")).unwrap(),
        "legacy",
    );
}

#[test]
fn legacy_database_is_imported_and_kept_until_the_vault() {
    let sandbox = Sandbox::new();
    write_legacy(&sandbox);
    fs::create_dir_all(sandbox.web()).unwrap();
    let store = sandbox.store();
    let state = store.load().unwrap();
    assert_eq!(first_name(&state), "legacy");
    assert!(sandbox.legacy().join("familiweave.db").exists());
    assert!(!sandbox.data().join("tacitweave.db.migrating").exists());

    // Nothing in these places can be lost, because they hold no files.
    fs::create_dir_all(sandbox.data().join("local-files")).unwrap();
    assert_eq!(state.unimported, Vec::<String>::new());
    clean(
        store
            .commit_vault(state.generation, &envelope("v", 1, 1), false)
            .unwrap(),
    );
    assert!(!sandbox.legacy().exists());
    assert!(!sandbox.web().exists());
    assert!(!sandbox.data().join("local-files").exists());
}

fn first_name(state: &LoadedState) -> &str {
    state.snapshot.as_ref().unwrap()["motifs"][0]["name"]
        .as_str()
        .unwrap()
}

fn write_database(path: PathBuf, name: &str) -> String {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    v015_save(&Connection::open(&path).unwrap(), name);
    path.parent().unwrap().to_str().unwrap().to_string()
}

#[test]
fn a_second_legacy_database_is_reported_and_never_deleted_unseen() {
    let sandbox = Sandbox::new();
    write_legacy(&sandbox);
    let path = sandbox.at("support/com.iceptless.tacitweave/tacitweave.db");
    let second = write_database(path.clone(), "SECOND-ONLY-COPY");
    let web = sandbox.at("webkit/com.iceptless.tacitweave");
    write_file(web.join("localstorage.sqlite3"), "synthetic");
    let kept = [second, web.to_str().unwrap().to_string()];
    let before = fs::read(&path).unwrap();
    let store = sandbox.store();
    let state = store.load().unwrap();
    assert_eq!(first_name(&state), "legacy");
    assert_eq!(state.unimported, kept);
    clean(store.commit_vault(1, &envelope("v", 1, 1), false).unwrap());
    assert!(!sandbox.legacy().exists());
    assert_eq!(fs::read(&path).unwrap(), before);
    // Still reported after a restart, until the user deletes everything.
    let store = sandbox.store();
    assert_eq!(store.load().unwrap().unimported, kept);
    clean(store.clear().unwrap());
    assert!(!path.exists() && !web.exists());
    assert!(store.load().unwrap().unimported.is_empty());
}

#[test]
fn a_database_that_was_never_written_still_receives_the_legacy_records() {
    let sandbox = Sandbox::new();
    let early = sandbox.store();
    assert_eq!(early.load().unwrap().generation, 0);
    write_legacy(&sandbox);
    let store = sandbox.store();
    let state = store.load().unwrap();
    assert_eq!((state.generation, first_name(&state)), (1, "legacy"));
    // An instance that saw the empty database cannot write over the import.
    assert_eq!(
        early
            .commit_plain(0, &snapshot("a"), false, false)
            .unwrap_err(),
        "generation_conflict"
    );
    clean(store.commit_vault(1, &envelope("v", 1, 1), false).unwrap());
    assert!(!sandbox.legacy().exists());
}

/// v0.1.5 leaves empty collections after the last record was deleted by hand.
#[test]
fn records_that_were_deleted_one_by_one_do_not_come_back() {
    let sandbox = Sandbox::new();
    write_legacy(&sandbox);
    fs::create_dir_all(sandbox.data()).unwrap();
    v015_save(&sandbox.raw(), "x");
    put(&sandbox.raw(), "motifs", "[]");
    let store = sandbox.store();
    let state = store.load().unwrap();
    assert_eq!(state.snapshot.unwrap()["motifs"], json!([]));
    assert_eq!(state.unimported, [text(&sandbox.legacy())]);
    clean(store.commit_vault(0, &envelope("v", 1, 1), false).unwrap());
    assert!(sandbox.legacy().join("familiweave.db").exists());
}

/// A user who began with v0.1.2, went on with v0.1.5 and now opens this version.
#[test]
fn the_usual_upgrade_keeps_and_reports_what_cannot_be_compared() {
    for (current, database_stays) in [("edited since", true), ("legacy", false)] {
        let sandbox = Sandbox::new();
        write_legacy(&sandbox);
        let backup = write_file(sandbox.legacy().join("local-files/backup.json"), "BACKUP");
        let copy = write_file(sandbox.data().join("local-files/backup.json"), "BACKUP");
        let web = write_file(
            sandbox.web().join("WebsiteData/localstorage.sqlite3"),
            "NEWER",
        );
        v015_save(&sandbox.raw(), current);
        let expected = [
            text(&sandbox.legacy()),
            text(&sandbox.data().join("local-files")),
            text(&sandbox.web()),
        ];
        let store = sandbox.store();
        let state = store.load().unwrap();
        assert_eq!(first_name(&state), current);
        assert_eq!(state.unimported, expected);
        clean(store.commit_vault(0, &envelope("v", 1, 1), false).unwrap());
        // Records that were compared are gone, everything else is still reported.
        let database = sandbox.legacy().join("familiweave.db");
        assert_eq!(database.exists(), database_stays);
        for (path, content) in [(&backup, "BACKUP"), (&copy, "BACKUP"), (&web, "NEWER")] {
            assert_eq!(fs::read_to_string(path).unwrap(), content);
        }
        assert_eq!(store.load().unwrap().unimported, expected);
        drop(store);
        let store = sandbox.store();
        assert_eq!(store.load().unwrap().unimported, expected);
        // The way to remove them all.
        clean(store.clear().unwrap());
        assert!(!sandbox.legacy().exists() && !sandbox.web().exists() && !copy.exists());
        assert!(sandbox.store().load().unwrap().unimported.is_empty());
    }
}

/// v0.1.2 ignored a failed database write and kept only the WebView copy.
#[test]
fn an_empty_legacy_database_says_nothing_about_the_files_beside_it() {
    let sandbox = Sandbox::new();
    fs::create_dir_all(sandbox.legacy()).unwrap();
    Connection::open(sandbox.legacy().join("familiweave.db"))
        .unwrap()
        .execute_batch("CREATE TABLE local_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
        .unwrap();
    let web = write_file(sandbox.web().join("localstorage.sqlite3"), "WEB-ONLY-COPY");
    let store = sandbox.store();
    let state = store.load().unwrap();
    assert_eq!(state.mode, Mode::Empty);
    assert_eq!(state.unimported, [text(&sandbox.web())]);
    clean(store.commit_vault(0, &envelope("v", 1, 1), false).unwrap());
    assert_eq!(fs::read_to_string(web).unwrap(), "WEB-ONLY-COPY");
    assert!(!sandbox.legacy().exists());
}

#[test]
fn a_row_that_is_not_text_never_blocks_opening_or_importing() {
    let damage = |connection: &Connection| {
        connection
            .execute(
                "UPDATE local_state SET value = CAST(x'5bff31' AS TEXT) WHERE key = 'signals'",
                [],
            )
            .unwrap();
    };
    let sandbox = Sandbox::new();
    write_legacy(&sandbox);
    fs::create_dir_all(sandbox.data()).unwrap();
    v015_save(&sandbox.raw(), "current");
    damage(&sandbox.raw());
    let state = sandbox.store().load().unwrap();
    assert_eq!(first_name(&state), "current");
    assert_eq!(state.unreadable_rows[0].value, "5bff31");
    assert_eq!(state.unimported, [text(&sandbox.legacy())]);

    // Imported as stored, so that an export of the raw data is complete.
    let sandbox = Sandbox::new();
    write_legacy(&sandbox);
    damage(&Connection::open(sandbox.legacy().join("familiweave.db")).unwrap());
    let state = sandbox.store().load().unwrap();
    assert_eq!(first_name(&state), "legacy");
    assert_eq!(state.unreadable_rows[0].value, "5bff31");
    assert_eq!(state.unimported, Vec::<String>::new());
}

#[cfg(unix)]
#[test]
fn the_target_of_a_linked_legacy_database_is_reported() {
    let sandbox = Sandbox::new();
    write_legacy(&sandbox);
    let link = sandbox.legacy().join("familiweave.db");
    let target = sandbox.0.join("real.db");
    fs::rename(&link, &target).unwrap();
    std::os::unix::fs::symlink(&target, &link).unwrap();
    let expected = [text(&fs::canonicalize(&target).unwrap())];
    let store = sandbox.store();
    assert_eq!(first_name(&store.load().unwrap()), "legacy");
    // Reported until the user removes it, also by a save and by "delete everything".
    let result = store.commit_vault(1, &envelope("v", 1, 1), false).unwrap();
    assert_eq!(result.leftovers, expected);
    // Also when it is read again, and after a restart.
    assert_eq!(store.load().unwrap().leftovers, expected);
    assert_eq!(sandbox.store().load().unwrap().leftovers, expected);
    let result = store.commit_vault(2, &envelope("v", 1, 2), false).unwrap();
    assert_eq!(result.leftovers, expected);
    assert_eq!(store.clear().unwrap().leftovers, expected);
    assert!(target.exists());
}

#[test]
fn a_legacy_database_that_differs_or_changed_is_kept() {
    // Already imported by v0.1.5: the same rows are verified, others are not.
    for (current, is_kept) in [("legacy", false), ("edited", true)] {
        let sandbox = Sandbox::new();
        write_legacy(&sandbox);
        fs::create_dir_all(sandbox.data()).unwrap();
        v015_save(&sandbox.raw(), current);
        let store = sandbox.store();
        let state = store.load().unwrap();
        assert_eq!(first_name(&state), current);
        assert_eq!(!state.unimported.is_empty(), is_kept);
        clean(store.commit_vault(0, &envelope("v", 1, 1), false).unwrap());
        assert_eq!(sandbox.legacy().exists(), is_kept);
    }
    // The old app wrote to it after the import.
    let sandbox = Sandbox::new();
    write_legacy(&sandbox);
    let store = sandbox.store();
    store.load().unwrap();
    let path = sandbox.legacy().join("familiweave.db");
    v015_save(&Connection::open(&path).unwrap(), "written later");
    clean(store.commit_vault(1, &envelope("v", 1, 1), false).unwrap());
    assert!(path.exists());
    // Known in the same session, not only after a restart.
    let expected = [text(&sandbox.legacy())];
    assert_eq!(store.load().unwrap().unimported, expected);
    assert_eq!(sandbox.store().load().unwrap().unimported, expected);
}

#[test]
fn a_damaged_legacy_database_beside_records_is_kept_and_does_not_block() {
    let sandbox = Sandbox::new();
    sandbox
        .store()
        .commit_plain(0, &snapshot("a"), false, false)
        .unwrap();
    fs::create_dir_all(sandbox.legacy()).unwrap();
    let source = sandbox.legacy().join("familiweave.db");
    fs::write(&source, "not a database".repeat(100)).unwrap();
    let store = sandbox.store();
    assert_eq!(
        store.load().unwrap().unimported,
        [sandbox.legacy().to_str().unwrap()]
    );
    clean(store.commit_vault(1, &envelope("v", 1, 1), false).unwrap());
    assert!(source.exists());
}

#[test]
fn legacy_import_includes_pages_in_a_write_ahead_log() {
    let sandbox = Sandbox::new();
    fs::create_dir_all(sandbox.legacy()).unwrap();
    // An empty first candidate must not hide the one with records.
    Connection::open(sandbox.legacy().join("familiweave.db"))
        .unwrap()
        .execute_batch("CREATE TABLE local_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
        .unwrap();
    let legacy = Connection::open(sandbox.legacy().join("tacitweave.db")).unwrap();
    legacy
        .execute_batch("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;")
        .unwrap();
    v015_save(&legacy, "in the log");
    let state = sandbox.store().load().unwrap();
    assert_eq!(state.snapshot.unwrap()["motifs"][0]["name"], "in the log");
}

#[test]
fn failed_import_is_an_error_and_can_be_retried() {
    let sandbox = Sandbox::new();
    fs::create_dir_all(sandbox.legacy()).unwrap();
    let source = sandbox.legacy().join("familiweave.db");
    fs::write(&source, "not a database".repeat(100)).unwrap();
    let store = sandbox.store();
    for _ in 0..2 {
        assert!(
            store
                .load()
                .unwrap_err()
                .starts_with("legacy_migration_failed")
        );
        assert!(store.commit_plain(0, &snapshot("a"), false, false).is_err());
        assert!(!sandbox.data().join("tacitweave.db").exists());
    }
    // The same when an earlier start left a database without any row.
    fs::remove_file(&source).unwrap();
    assert_eq!(store.load().unwrap().mode, Mode::Empty);
    fs::write(&source, "not a database".repeat(100)).unwrap();
    let store = sandbox.store();
    assert!(
        store
            .load()
            .unwrap_err()
            .starts_with("legacy_migration_failed")
    );
    assert!(store.commit_plain(0, &snapshot("a"), false, false).is_err());
    fs::remove_file(&source).unwrap();
    write_legacy(&sandbox);
    assert_eq!(store.load().unwrap().mode, Mode::Plain);
}

#[test]
fn a_failed_import_names_the_file_and_every_old_place_and_goes_on_without_it() {
    let sandbox = Sandbox::new();
    // An earlier start left a current database without any row.
    assert_eq!(sandbox.store().load().unwrap().mode, Mode::Empty);
    let damaged = write_file(sandbox.legacy().join("familiweave.db"), "not a database");
    let second = sandbox.at("support/com.iceptless.familiweave");
    write_database(second.join("familiweave.db"), "SECOND");
    write_file(sandbox.web().join("localstorage.sqlite3"), "synthetic");
    write_file(sandbox.data().join("local-files/backup.json"), "synthetic");
    fs::create_dir_all(sandbox.at("webkit/com.iceptless.tacitweave")).unwrap();
    let store = sandbox.store();
    let error = store.load().unwrap_err();
    assert!(
        error.starts_with(&format!("legacy_migration_failed: {}: ", text(&damaged))),
        "{error}"
    );
    // What the user has to copy before deleting everything. An empty directory is not listed.
    assert_eq!(
        store.locations.occupied_old_places(),
        [
            text(&sandbox.data().join("local-files")),
            text(&sandbox.web()),
            text(&sandbox.legacy()),
            text(&second),
        ]
    );
    // The same process continues once the file was moved away.
    fs::rename(&damaged, sandbox.0.join("moved.db")).unwrap();
    assert_eq!(first_name(&store.load().unwrap()), "SECOND");
}

/// Fills the slots for attached databases, one of which VACUUM needs.
fn block_vacuum(store: &Store, block: bool) {
    store
        .with(|connection| {
            for index in 0..10 {
                let sql = if block {
                    format!("ATTACH ':memory:' AS slot{index}")
                } else {
                    format!("DETACH slot{index}")
                };
                connection.execute_batch(&sql).unwrap();
            }
            Ok(())
        })
        .unwrap();
}

#[test]
fn a_failed_vacuum_never_names_the_current_database_as_a_leftover() {
    let sandbox = Sandbox::new();
    let store = sandbox.store();
    store.commit_plain(0, &snapshot("a"), false, false).unwrap();
    block_vacuum(&store, true);
    for generation in 1..3 {
        let next = envelope("v", 1, generation);
        let result = store.commit_vault(generation as i64, &next, false).unwrap();
        assert_eq!(result.leftovers, Vec::<String>::new());
        assert_eq!(result.remnants, Remnants::Traces);
        assert_eq!(store.load().unwrap().remnants, Remnants::Traces);
    }
    // The next save tries again.
    block_vacuum(&store, false);
    let result = store.commit_vault(3, &envelope("v", 1, 3), false).unwrap();
    assert_eq!(result.remnants, Remnants::None);
    assert_eq!(store.load().unwrap().remnants, Remnants::None);

    // The same for "delete everything", which the next start completes.
    block_vacuum(&store, true);
    let result = store.clear().unwrap();
    assert_eq!(result.leftovers, Vec::<String>::new());
    assert_eq!(result.remnants, Remnants::Traces);
    let is_pending = || {
        dump(&sandbox.raw())
            .iter()
            .any(|row| row.contains("pending_cleanup"))
    };
    assert!(is_pending());
    let state = store.load().unwrap();
    assert_eq!(
        (state.mode, state.remnants, state.leftovers),
        (Mode::Empty, Remnants::Traces, vec![])
    );
    drop(store);
    let state = sandbox.store().load().unwrap();
    assert_eq!((state.mode, state.remnants), (Mode::Empty, Remnants::None));
    assert!(!is_pending());
}

#[cfg(unix)]
#[test]
fn a_link_between_the_old_and_the_current_database_is_not_an_old_copy() {
    use std::os::unix::fs::symlink;
    type Link = fn(&Sandbox, &Path) -> PathBuf;
    let database = |sandbox: &Sandbox| sandbox.data().join("tacitweave.db");
    // Each returns where the file of the current database is.
    let links: [Link; 4] = [
        |sandbox, database| {
            fs::create_dir_all(sandbox.legacy()).unwrap();
            symlink(database, sandbox.legacy().join("familiweave.db")).unwrap();
            database.to_path_buf()
        },
        |sandbox, database| {
            symlink(sandbox.data(), sandbox.legacy()).unwrap();
            database.to_path_buf()
        },
        // The other way round: the old place holds the file.
        |sandbox, database| {
            let real = sandbox.legacy().join("familiweave.db");
            fs::create_dir_all(sandbox.legacy()).unwrap();
            fs::rename(database, &real).unwrap();
            symlink(&real, database).unwrap();
            real
        },
        |sandbox, _| {
            fs::rename(sandbox.data(), sandbox.legacy()).unwrap();
            symlink(sandbox.legacy(), sandbox.data()).unwrap();
            sandbox.legacy().join("tacitweave.db")
        },
    ];
    for (index, link) in links.iter().enumerate() {
        let sandbox = Sandbox::new();
        let store = sandbox.store();
        store.commit_plain(0, &snapshot("a"), false, false).unwrap();
        drop(store);
        let real = link(&sandbox, &database(&sandbox));
        let store = sandbox.store();
        let state = store.load().unwrap();
        assert_eq!(first_name(&state), "a", "case {index}");
        assert_eq!(state.unimported, Vec::<String>::new(), "case {index}");
        assert_eq!(
            store.locations.occupied_old_places(),
            Vec::<String>::new(),
            "case {index}"
        );
        let result = store.commit_vault(1, &envelope("v", 1, 1), false).unwrap();
        assert_eq!(result.leftovers, Vec::<String>::new(), "case {index}");
        assert_eq!(result.unimported, Vec::<String>::new(), "case {index}");
        assert_eq!(result.remnants, Remnants::None, "case {index}");
        assert!(fs::metadata(&real).unwrap().is_file(), "case {index}");
        drop(store);
        let store = sandbox.store();
        assert_eq!(store.load().unwrap().mode, Mode::Vault, "case {index}");
        let result = store.clear().unwrap();
        assert_eq!(result.leftovers, Vec::<String>::new(), "case {index}");
        assert_eq!(result.remnants, Remnants::None, "case {index}");
        assert_eq!(store.load().unwrap().mode, Mode::Empty, "case {index}");
        assert!(fs::metadata(&real).unwrap().is_file(), "case {index}");
    }
}

/// Files beside a shared database are still old copies.
#[cfg(unix)]
#[test]
fn other_files_beside_a_shared_database_are_reported_one_by_one() {
    let sandbox = Sandbox::new();
    write_legacy(&sandbox);
    let backup = write_file(sandbox.legacy().join("local-files/backup.json"), "BACKUP");
    fs::create_dir_all(sandbox.data()).unwrap();
    std::os::unix::fs::symlink(
        sandbox.legacy().join("familiweave.db"),
        sandbox.data().join("tacitweave.db"),
    )
    .unwrap();
    let store = sandbox.store();
    let state = store.load().unwrap();
    assert_eq!(first_name(&state), "legacy");
    let expected = [text(backup.parent().unwrap())];
    assert_eq!(state.unimported, expected);
    assert_eq!(store.locations.occupied_old_places(), expected);
    clean(store.commit_vault(0, &envelope("v", 1, 1), false).unwrap());
    clean(store.clear().unwrap());
    assert!(!backup.exists());
    assert_eq!(store.load().unwrap().mode, Mode::Empty);
}

#[test]
fn clearing_is_the_way_out_of_a_failed_import() {
    let sandbox = Sandbox::new();
    fs::create_dir_all(sandbox.legacy()).unwrap();
    fs::write(
        sandbox.legacy().join("familiweave.db"),
        "not a database".repeat(100),
    )
    .unwrap();
    let store = sandbox.store();
    assert!(store.load().is_err());
    clean(store.clear().unwrap());
    assert_eq!(store.load().unwrap().mode, Mode::Empty);
    assert!(!sandbox.legacy().exists());
}

#[test]
fn nothing_is_imported_again_after_a_clear() {
    let sandbox = Sandbox::new();
    write_legacy(&sandbox);
    let store = sandbox.store();
    assert_eq!(store.load().unwrap().mode, Mode::Plain);
    clean(store.clear().unwrap());
    drop(store);
    // A restored backup brings the old directory back, and the database is lost.
    write_legacy(&sandbox);
    fs::remove_file(sandbox.data().join("tacitweave.db")).unwrap();
    assert_eq!(sandbox.store().load().unwrap().mode, Mode::Empty);
}

#[test]
fn clear_replaces_a_database_that_cannot_be_used() {
    let sandbox = Sandbox::new();
    fs::create_dir_all(sandbox.data()).unwrap();
    fs::write(sandbox.data().join("tacitweave.db"), "damaged".repeat(1000)).unwrap();
    let store = sandbox.store();
    assert!(store.load().unwrap_err().starts_with("database_corrupt"));
    // Reading must not have changed the file.
    assert_eq!(
        fs::read(sandbox.data().join("tacitweave.db")).unwrap(),
        "damaged".repeat(1000).as_bytes()
    );
    assert_eq!(clean(store.clear().unwrap()), 1);
    assert_eq!(store.load().unwrap().generation, 1);

    // The same when the rows cannot be deleted; the generation still increases.
    store.commit_plain(1, &snapshot("a"), false, false).unwrap();
    sandbox
        .raw()
        .execute_batch("CREATE TRIGGER fault BEFORE DELETE ON local_state BEGIN SELECT RAISE(ABORT, 'synthetic fault'); END")
        .unwrap();
    assert_eq!(clean(store.clear().unwrap()), 3);
    let state = store.load().unwrap();
    assert_eq!((state.generation, state.mode), (3, Mode::Empty));
}

#[test]
fn clear_reports_a_busy_database_and_still_removes_files() {
    let sandbox = Sandbox::new();
    write_legacy(&sandbox);
    let store = sandbox.store();
    store
        .with(|connection| {
            connection.busy_timeout(Duration::from_millis(50)).unwrap();
            Ok(())
        })
        .unwrap();
    let other = sandbox.raw();
    other.execute_batch("BEGIN IMMEDIATE").unwrap();
    let result = store.clear().unwrap();
    // The current database holds the only copy now, so it is not in the list.
    assert_eq!(result.leftovers, Vec::<String>::new());
    assert_eq!(result.remnants, Remnants::Records);
    assert!(!sandbox.legacy().exists());
    other.execute_batch("ROLLBACK").unwrap();
    assert_eq!(store.load().unwrap().mode, Mode::Plain);
    clean(store.clear().unwrap());
    assert_eq!(store.load().unwrap().mode, Mode::Empty);
}

#[cfg(unix)]
#[test]
fn leftovers_are_reported_and_retried() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let sandbox = Sandbox::new();
    write_legacy(&sandbox);
    let store = sandbox.store();
    store.load().unwrap();
    // A verified database that cannot be removed is retried by the next save.
    fs::set_permissions(sandbox.legacy(), fs::Permissions::from_mode(0o500)).unwrap();
    let result = store.commit_vault(1, &envelope("v", 1, 1), false).unwrap();
    assert_eq!(
        result.leftovers,
        [text(&sandbox.legacy().join("familiweave.db"))]
    );
    fs::set_permissions(sandbox.legacy(), fs::Permissions::from_mode(0o700)).unwrap();
    // One location that cannot be removed, and one that must not be followed.
    let blocked = sandbox.legacy().join("local-files");
    write_file(blocked.join("export.json"), "{}");
    fs::set_permissions(&blocked, fs::Permissions::from_mode(0o500)).unwrap();
    let outside = sandbox.0.join("outside");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("keep.txt"), "keep").unwrap();
    symlink(&outside, sandbox.data().join("local-files")).unwrap();

    clean(store.commit_vault(2, &envelope("v", 1, 2), false).unwrap());
    assert_eq!(
        store.load().unwrap().unimported,
        [
            text(&sandbox.legacy()),
            text(&sandbox.data().join("local-files"))
        ]
    );
    assert!(!sandbox.legacy().join("familiweave.db").exists());
    assert_eq!(store.load().unwrap().mode, Mode::Vault);

    let result = store.clear().unwrap();
    assert_eq!(result.leftovers.len(), 2, "{:?}", result.leftovers);
    assert_eq!(
        fs::read_to_string(outside.join("keep.txt")).unwrap(),
        "keep"
    );

    fs::set_permissions(&blocked, fs::Permissions::from_mode(0o700)).unwrap();
    fs::remove_file(sandbox.data().join("local-files")).unwrap();
    // Still there, and named again; only another "delete everything" removes it.
    let result = store.commit_vault(4, &envelope("v", 1, 1), false).unwrap();
    assert_eq!(result.unimported, [text(&sandbox.legacy())]);
    assert!(blocked.join("export.json").exists());
    clean(store.clear().unwrap());
    assert!(!sandbox.legacy().exists());
}

#[cfg(unix)]
#[test]
fn an_incomplete_clear_does_not_condemn_files_that_appear_later() {
    use std::os::unix::fs::PermissionsExt;
    let sandbox = Sandbox::new();
    write_legacy(&sandbox);
    let blocked = sandbox.legacy().join("blocked");
    write_file(blocked.join("old.txt"), "old");
    fs::set_permissions(&blocked, fs::Permissions::from_mode(0o500)).unwrap();
    let store = sandbox.store();
    assert_eq!(store.clear().unwrap().leftovers.len(), 1);
    drop(store);

    // Copies put back after the deletion, or written by another version.
    let web = sandbox.web().join("localstorage.sqlite3");
    let export = sandbox.data().join("local-files/backup.json");
    write_file(web.clone(), "ONLY COPY");
    write_file(export.clone(), "ONLY COPY");
    let store = sandbox.store();
    let state = store.load().unwrap();
    assert_eq!(state.unimported.len(), 3, "{:?}", state.unimported);
    let result = store
        .commit_vault(state.generation, &envelope("v", 1, 1), false)
        .unwrap();
    fs::set_permissions(&blocked, fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(result.unimported.len(), 3, "{:?}", result.unimported);
    assert!(web.exists() && export.exists() && blocked.join("old.txt").exists());
}

/// Removing the link would hide the records in its target from the user.
#[cfg(unix)]
#[test]
fn clear_leaves_a_linked_database_that_cannot_be_opened() {
    use std::os::unix::fs::symlink;
    for exists in [true, false] {
        let sandbox = Sandbox::new();
        let target = sandbox.at("outside/real.db");
        if exists {
            write_file(target.clone(), &"not a database".repeat(100));
        }
        let link = sandbox.data().join("tacitweave.db");
        fs::create_dir_all(sandbox.data()).unwrap();
        symlink(&target, &link).unwrap();
        let store = sandbox.store();
        assert!(store.load().is_err());
        for _ in 0..2 {
            let result = store.clear().unwrap();
            assert_eq!(result.remnants, Remnants::Linked);
            assert_eq!(result.leftovers, Vec::<String>::new());
        }
        assert!(files::is_link(&link));
        assert_eq!(target.exists(), exists);
        assert!(store.load().is_err());
    }
}

/// The mark from the import must not outlive the imported records.
#[test]
fn an_old_database_is_kept_once_the_current_one_lost_its_records() {
    // By v0.1.5 "delete all" and a restored backup, or by importing a file here.
    for by_v015 in [true, false] {
        for restart in [true, false] {
            let sandbox = Sandbox::new();
            write_legacy(&sandbox);
            let mut store = sandbox.store();
            assert_eq!(first_name(&store.load().unwrap()), "legacy");
            let mut generation = 1;
            if by_v015 {
                sandbox
                    .raw()
                    .execute("DELETE FROM local_state", [])
                    .unwrap();
            } else {
                generation = store
                    .commit_plain(1, &snapshot("other"), false, false)
                    .unwrap()
                    .generation;
            }
            if restart {
                store = sandbox.store();
            }
            let expected = [text(&sandbox.legacy())];
            assert_eq!(store.load().unwrap().unimported, expected);
            let result = store
                .commit_vault(generation, &envelope("v", 1, 1), false)
                .unwrap();
            assert_eq!(result.unimported, expected);
            assert_eq!(clean(result), generation + 1);
            assert!(sandbox.legacy().join("familiweave.db").exists());
        }
    }
}

/// Only equal content counts: the same id may stand for another version.
#[test]
fn an_old_database_goes_only_if_every_entry_is_still_there_unchanged() {
    let entry = |id: &str, name: &str| json!({ "id": id, "name": name });
    let link = |id: &str| json!({ "id": id, "from": "a", "to": "b" });
    let layout = |x: f64, links: Vec<Value>, carried: Value| json!({ "version": "field-layout-v1", "positions": { "a": { "x": x, "y": 0.5 } }, "links": links, "carried": carried });
    let one = || entry("1", "one");
    let carried = || json!({ "quarantine": [{ "raw": "ONLY COPY" }] });
    let same = || layout(0.1, vec![link("l")], carried());
    let cases = [
        // New entries, another order and moved nodes do not matter.
        (
            vec![one()],
            vec![entry("3", "new"), one()],
            layout(0.9, vec![link("m"), link("l")], carried()),
            false,
        ),
        (vec![one(), entry("2", "two")], vec![one()], same(), true),
        (vec![entry("1", "older text")], vec![one()], same(), true),
        (
            vec![one(), entry("1", "second with this id")],
            vec![one()],
            same(),
            true,
        ),
        (
            vec![json!({ "captureId": "1", "name": "x" })],
            vec![one()],
            same(),
            true,
        ),
        (
            vec![one()],
            vec![one()],
            layout(0.1, vec![], carried()),
            true,
        ),
        (
            vec![one()],
            vec![one()],
            layout(0.1, vec![link("l")], json!({})),
            true,
        ),
    ];
    for (index, (old, new, field, is_kept)) in cases.into_iter().enumerate() {
        let sandbox = Sandbox::new();
        write_legacy(&sandbox);
        let legacy = Connection::open(sandbox.legacy().join("familiweave.db")).unwrap();
        put(&legacy, "motifs", &json!(old).to_string());
        put(&legacy, "field", &same().to_string());
        drop(legacy);
        let store = sandbox.store();
        store.load().unwrap();
        let mut next = snapshot("unused");
        next["motifs"] = json!(new);
        next["field"] = field;
        store.commit_plain(1, &next, false, false).unwrap();
        let kept = if is_kept {
            vec![text(&sandbox.legacy())]
        } else {
            vec![]
        };
        assert_eq!(store.load().unwrap().unimported, kept, "case {index}");
        clean(store.commit_vault(2, &envelope("v", 1, 1), false).unwrap());
        assert_eq!(store.load().unwrap().unimported, kept, "case {index}");
        assert_eq!(sandbox.legacy().exists(), is_kept, "case {index}");
    }
}

/// The comparison runs at every load, so it must not grow with the square of the entries.
#[test]
fn comparing_a_large_old_database_is_fast() {
    let sandbox = Sandbox::new();
    write_legacy(&sandbox);
    let entries = |from: usize| {
        (from..20_000)
            .map(|id| json!({ "id": id.to_string(), "name": format!("entry {id}") }))
            .collect::<Vec<_>>()
    };
    put(
        &Connection::open(sandbox.legacy().join("familiweave.db")).unwrap(),
        "motifs",
        &json!(entries(1)).to_string(),
    );
    let store = sandbox.store();
    store.load().unwrap();
    let mut next = snapshot("unused");
    next["motifs"] = json!(entries(0));
    store.commit_plain(1, &next, false, false).unwrap();
    let started = Instant::now();
    assert_eq!(store.load().unwrap().unimported, Vec::<String>::new());
    // Well under a second in a debug build; the quadratic version took minutes.
    assert!(
        started.elapsed() < Duration::from_secs(20),
        "{:?}",
        started.elapsed()
    );
    eprintln!("load with 20000 old entries: {:?}", started.elapsed());
}

/// Its records may have been deleted in the vault since, which nobody can see here.
#[test]
fn an_old_database_that_is_put_back_after_its_deletion_is_kept() {
    let sandbox = Sandbox::new();
    write_legacy(&sandbox);
    let path = sandbox.legacy().join("familiweave.db");
    let backup = fs::read(&path).unwrap();
    let store = sandbox.store();
    store.load().unwrap();
    block_vacuum(&store, true);
    let result = store.commit_vault(1, &envelope("v", 1, 1), false).unwrap();
    assert_eq!(result.remnants, Remnants::Traces);
    assert!(!path.exists());
    fs::create_dir_all(sandbox.legacy()).unwrap();
    fs::write(&path, backup).unwrap();
    block_vacuum(&store, false);
    let result = store.commit_vault(2, &envelope("v", 1, 2), false).unwrap();
    assert_eq!(result.unimported, [text(&sandbox.legacy())]);
    assert!(path.exists());
}

#[cfg(unix)]
#[test]
fn a_second_instance_names_the_same_leftovers() {
    use std::os::unix::fs::PermissionsExt;
    let sandbox = Sandbox::new();
    write_legacy(&sandbox);
    let (first, second) = (sandbox.store(), sandbox.store());
    first.load().unwrap();
    second.load().unwrap();
    fs::set_permissions(sandbox.legacy(), fs::Permissions::from_mode(0o500)).unwrap();
    let result = first.commit_vault(1, &envelope("v", 1, 1), false).unwrap();
    let state = second.load().unwrap();
    fs::set_permissions(sandbox.legacy(), fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(result.leftovers.len(), 1);
    assert_eq!(state.leftovers, result.leftovers);
}

#[cfg(unix)]
#[test]
fn an_old_database_is_kept_when_the_vault_it_was_compared_with_is_discarded() {
    use std::os::unix::fs::PermissionsExt;
    // The next vault, whether a v0.1.5 copy is in the way, and what must happen.
    for (vault, conflict, is_kept) in [
        ("w", true, true),
        ("v", true, true),
        ("w", false, true),
        ("v", false, false),
    ] {
        let sandbox = Sandbox::new();
        write_legacy(&sandbox);
        let old = sandbox.legacy().join("familiweave.db");
        let store = sandbox.store();
        store.load().unwrap();
        fs::set_permissions(sandbox.legacy(), fs::Permissions::from_mode(0o500)).unwrap();
        let result = store.commit_vault(1, &envelope("v", 1, 1), false).unwrap();
        fs::set_permissions(sandbox.legacy(), fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(result.leftovers.len(), 1);
        if conflict {
            put(&sandbox.raw(), "encrypted", LEGACY);
        }
        let result = store
            .commit_vault(2, &envelope(vault, 1, 2), conflict)
            .unwrap();
        assert_eq!(old.exists(), is_kept, "{vault} {conflict}");
        assert_eq!(result.unimported.len(), usize::from(is_kept));
        assert_eq!(result.leftovers, Vec::<String>::new());
    }
}

#[test]
fn a_second_instance_sees_what_the_first_could_not_clean_up() {
    let sandbox = Sandbox::new();
    let first = sandbox.store();
    first.commit_plain(0, &snapshot("a"), false, false).unwrap();
    let second = sandbox.store();
    second.load().unwrap();
    first.commit_vault(1, &envelope("v", 1, 1), false).unwrap();
    sandbox
        .raw()
        .execute(
            "INSERT INTO local_meta (key, value) VALUES ('pending_cleanup', 'vacuum')",
            [],
        )
        .unwrap();
    let export = write_file(sandbox.data().join("local-files/backup.json"), "{}");
    let state = second.load().unwrap();
    assert_eq!(state.mode, Mode::Vault);
    assert_eq!(state.remnants, Remnants::Traces);
    assert_eq!(state.unimported, [text(export.parent().unwrap())]);
}

#[cfg(unix)]
#[test]
fn an_interrupted_clean_up_resumes_at_the_next_start() {
    use std::os::unix::fs::PermissionsExt;
    let sandbox = Sandbox::new();
    write_legacy(&sandbox);
    let store = sandbox.store();
    store.load().unwrap();
    // What the commit writes in its transaction before any clean-up.
    fs::set_permissions(sandbox.legacy(), fs::Permissions::from_mode(0o500)).unwrap();
    store.commit_vault(1, &envelope("v", 1, 1), false).unwrap();
    drop(store);
    fs::set_permissions(sandbox.legacy(), fs::Permissions::from_mode(0o700)).unwrap();
    // The state after a kill between the commit and the clean-up.
    sandbox
        .raw()
        .execute(
            "UPDATE local_meta SET value = 'vacuum' WHERE key = 'pending_cleanup'",
            [],
        )
        .unwrap();
    assert_eq!(sandbox.store().load().unwrap().mode, Mode::Vault);
    assert!(!sandbox.legacy().exists());
    assert!(
        !dump(&sandbox.raw())
            .iter()
            .any(|row| row.contains("pending_cleanup") || row.contains("legacy_verified"))
    );
}

#[test]
fn connections_are_durable_and_overwrite_deleted_content() {
    let sandbox = Sandbox::new();
    let pragma = |name: &str| {
        sandbox
            .store()
            .with(|connection| {
                Ok(connection
                    .query_row(&format!("PRAGMA {name}"), [], |row| row.get::<_, i64>(0))
                    .unwrap())
            })
            .unwrap()
    };
    assert_eq!(pragma("synchronous"), 2);
    assert_eq!(pragma("fullfsync"), 1);
    assert_eq!(pragma("secure_delete"), 1);
    assert_eq!(pragma("busy_timeout"), 5000);
}

#[test]
fn a_newer_schema_version_is_not_lowered() {
    let sandbox = Sandbox::new();
    sandbox.store().load().unwrap();
    let raw = sandbox.raw();
    raw.execute(
        "UPDATE local_meta SET value = '10' WHERE key = 'schema_version'",
        [],
    )
    .unwrap();
    sandbox.store().load().unwrap();
    assert!(dump(&raw).contains(&"meta|schema_version|10".to_string()));
}

#[cfg(unix)]
#[test]
fn files_are_private_and_old_modes_are_repaired() {
    use std::os::unix::fs::PermissionsExt;
    let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
    let sandbox = Sandbox::new();
    let database = sandbox.data().join("tacitweave.db");
    sandbox.store().load().unwrap();
    assert_eq!((mode(&sandbox.data()), mode(&database)), (0o700, 0o600));

    let exports = sandbox.data().join("local-files");
    fs::create_dir_all(&exports).unwrap();
    fs::write(exports.join("old.json"), "{}").unwrap();
    for (path, open) in [
        (&sandbox.data(), 0o755),
        (&database, 0o644),
        (&exports, 0o755),
        (&exports.join("old.json"), 0o644),
    ] {
        fs::set_permissions(path, fs::Permissions::from_mode(open)).unwrap();
    }
    let store = sandbox.store();
    store.load().unwrap();
    assert_eq!((mode(&sandbox.data()), mode(&database)), (0o700, 0o600));
    assert_eq!(
        (mode(&exports), mode(&exports.join("old.json"))),
        (0o700, 0o600)
    );
    // The rollback journal holds old content, so it needs the same mode.
    store
        .with(|connection| {
            connection
                .execute_batch("BEGIN IMMEDIATE; UPDATE vault_state SET generation = 9;")
                .unwrap();
            assert_eq!(mode(&sandbox.data().join("tacitweave.db-journal")), 0o600);
            connection.execute_batch("ROLLBACK").unwrap();
            Ok(())
        })
        .unwrap();
}

#[test]
fn exports_never_overwrite() {
    let sandbox = Sandbox::new();
    let directory = sandbox.0.join("downloads");
    let write =
        |contents: &str| files::write_export(&directory, "backup.v1.json", contents).unwrap();
    let paths = [write("a"), write("b"), write("c")];
    assert_eq!(
        paths
            .each_ref()
            .map(|path| path.file_name().unwrap().to_str().unwrap()),
        ["backup.v1.json", "backup.v1-1.json", "backup.v1-2.json"]
    );
    assert_eq!(
        paths
            .each_ref()
            .map(|path| fs::read_to_string(path).unwrap()),
        ["a", "b", "c"]
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::{PermissionsExt, symlink};
        assert_eq!(
            fs::metadata(&paths[0]).unwrap().permissions().mode() & 0o777,
            0o600
        );
        // A planted link is a name that is taken, not a place to write to.
        symlink(sandbox.0.join("elsewhere"), directory.join("link.json")).unwrap();
        let path = files::write_export(&directory, "link.json", "x").unwrap();
        assert!(path.ends_with("link-1.json"));
        assert!(!sandbox.0.join("elsewhere").exists());
    }
    let oversize = "a".repeat(MAX_EXPORT_BYTES + 1);
    assert_eq!(
        files::write_export(&directory, "large.json", &oversize).unwrap_err(),
        "payload_too_large"
    );
}

#[test]
fn export_names_are_strict() {
    let sandbox = Sandbox::new();
    for name in [
        "",
        ".json",
        "json",
        "../x.json",
        "/tmp/x.json",
        "a/b.json",
        "a\\b.json",
        "C:x.json",
        "a..json",
        ".env.json",
        "-x.json",
        "a b.json",
        "a\n.json",
        "a\0.json",
        "a.json ",
        "a.json.",
        "a.sh",
        "a.command",
        "a.html",
        "a.JSON",
        "备份.json",
        "NUL.json",
        "com1.json",
        "con.x.json",
        &format!("{}.json", "a".repeat(116)),
    ] {
        assert_eq!(
            files::write_export(&sandbox.0, name, "x").unwrap_err(),
            "invalid_export_name",
            "{name:?}"
        );
    }
    assert_eq!(fs::read_dir(&sandbox.0).unwrap().count(), 0);
    for name in [
        "tacitweave-encrypted-backup.json",
        "recovery_key.txt",
        "2026-12-26.json",
    ] {
        files::write_export(&sandbox.0, name, "x").unwrap();
    }
}

#[test]
fn release_content_policy_is_narrow() {
    let config: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    let policy = config["app"]["security"]["csp"].as_str().unwrap();
    let directive = |name: &str| {
        policy
            .split(';')
            .map(|part| part.split_whitespace().collect::<Vec<_>>())
            .find(|part| part.first() == Some(&name))
            .unwrap()[1..]
            .to_vec()
    };
    assert_eq!(directive("script-src"), ["'self'"]);
    assert_eq!(
        directive("connect-src"),
        [
            "'self'",
            "ipc:",
            "http://ipc.localhost",
            "https://api.github.com/repos/haeliotang/tacitweave/releases/latest",
            "ws://127.0.0.1:*",
        ]
    );
}

/// Command and argument names as the frontend sends them.
#[test]
fn commands_match_the_documented_interface() {
    use tauri::{
        Manager,
        ipc::{CallbackFn, InvokeBody},
        test::{INVOKE_KEY, get_ipc_response, mock_builder, mock_context, noop_assets},
        webview::InvokeRequest,
    };
    let sandbox = Sandbox::new();
    let app = mock_builder()
        .invoke_handler(tauri::generate_handler![
            crate::db_status,
            crate::load_state,
            crate::commit_plain,
            crate::commit_vault,
            crate::clear_state
        ])
        .build(mock_context(noop_assets()))
        .unwrap();
    app.manage(sandbox.store());
    let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let call = |command: &str, arguments: Value| {
        let request = InvokeRequest {
            cmd: command.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: window.url().unwrap(),
            body: InvokeBody::Json(arguments),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        };
        get_ipc_response(&window, request).map(|body| body.deserialize::<Value>().unwrap())
    };
    assert_eq!(
        call(
            "commit_plain",
            json!({ "expectedGeneration": 0, "snapshot": snapshot("a") })
        ),
        Ok(json!({ "generation": 1 }))
    );
    let stored = envelope("v", 1, 1);
    assert_eq!(
        call(
            "commit_vault",
            json!({ "expectedGeneration": 1, "envelope": stored })
        ),
        Ok(json!({ "generation": 2, "leftovers": [], "unimported": [], "remnants": "none" }))
    );
    put(&sandbox.raw(), "encrypted", LEGACY);
    let next = envelope("v", 1, 2);
    let arguments = json!({ "expectedGeneration": 2, "envelope": next });
    assert_eq!(
        call("commit_vault", arguments),
        Err(json!("state_conflict"))
    );
    let arguments = json!({ "expectedGeneration": 2, "envelope": next, "resolveConflict": true });
    assert_eq!(
        call("commit_vault", arguments),
        Ok(json!({ "generation": 3, "leftovers": [], "unimported": [], "remnants": "none" }))
    );
    let arguments =
        json!({ "expectedGeneration": 3, "snapshot": snapshot("b"), "leaveVault": false });
    assert_eq!(call("commit_plain", arguments), Err(json!("vault_present")));
    let arguments =
        json!({ "expectedGeneration": 3, "snapshot": snapshot("b"), "leaveVault": true });
    assert_eq!(
        call("commit_plain", arguments),
        Ok(json!({ "generation": 4 }))
    );
    assert_eq!(
        call("clear_state", json!({})),
        Ok(json!({ "generation": 5, "leftovers": [], "unimported": [], "remnants": "none" }))
    );
    assert_eq!(
        call("load_state", json!({})),
        Ok(
            json!({ "generation": 5, "mode": "empty", "snapshot": null, "envelope": null, "legacyEncrypted": null, "unreadableKeys": [], "unreadableRows": [], "unimported": [], "leftovers": [], "remnants": "none" })
        )
    );
    assert_eq!(call("db_status", json!({})).unwrap()["schema_version"], 3);
}
