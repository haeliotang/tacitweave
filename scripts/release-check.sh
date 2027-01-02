#!/bin/sh
# SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
# SPDX-License-Identifier: AGPL-3.0-or-later
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "1/9 dependency audit"
pnpm audit --audit-level high
for manifest in rust/Cargo.toml apps/desktop/src-tauri/Cargo.toml; do
  cargo deny --locked --manifest-path "$manifest" check advisories bans sources licenses
done
echo "2/9 crypto inventory and secret scan"
pnpm crypto:inventory
gitleaks git --redact=100 --no-banner .
echo "3/9 unit tests"
pnpm test
echo "4/9 SIL harness"
pnpm sil:test
echo "5/9 precision simulation"
pnpm lsm0:precision --replicates 50 --bootstrap 50
echo "6/9 production build"
pnpm build
echo "7/9 bundle guard"
pnpm check:symbolic-path
echo "8/9 browser E2E (requires pnpm e2e:install once)"
pnpm e2e
echo "9/9 Rust tests"
cargo test --locked --manifest-path rust/Cargo.toml
cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml

echo "Release checks passed. Next: inspect the diff, tag vX.Y.Z, push the tag, verify the Desktop builds assets, then sign them offline (docs/release-signing.md). Until then the release is unsigned."
