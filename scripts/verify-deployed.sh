#!/usr/bin/env bash
# Checks that the contracts running on testnet are this repository's code.
#
# For each contract in deploy/deployed-from.json: build it from the commit it was deployed
# from, fetch the wasm that runs at its address in deploy/testnet.json, and compare the two
# SHA-256 hashes. Needs git, jq, the Rust toolchain in rust-toolchain.toml and stellar-cli 30,
# on Apple silicon: the host goes into the build, see .github/workflows/ci.yml.
# Read-only: it signs nothing and needs no key.
set -euo pipefail
cd "$(dirname "$0")/.."

RPC=${RPC_URL:-https://soroban-testnet.stellar.org}
PASSPHRASE="Test SDF Network ; September 2015"
TMP=$(mktemp -d)
trap 'git worktree remove --force "$TMP/src" >/dev/null 2>&1 || true; rm -rf "$TMP"' EXIT

sha() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -c1-64; }
fail=0
for name in $(jq -r 'keys[] | select(startswith("_") | not)' deploy/deployed-from.json); do
  pkg=$(jq -r ".$name.package" deploy/deployed-from.json)
  wasm=$(jq -r ".$name.wasm" deploy/deployed-from.json)
  commit=$(jq -r ".$name.commit" deploy/deployed-from.json)
  id=$(jq -r ".contracts.$name" deploy/testnet.json)

  if [ "$commit" = "HEAD" ]; then
    dir=.
  else
    git worktree remove --force "$TMP/src" >/dev/null 2>&1 || true
    git worktree add -q "$TMP/src" "$commit"
    cp rust-toolchain.toml "$TMP/src/" # the same pinned compiler, also for commits made before it was pinned
    dir="$TMP/src"
  fi
  if ! (cd "$dir" && stellar contract build --package "$pkg" >"$TMP/build.log" 2>&1); then
    cat "$TMP/build.log" >&2; echo "$name: build failed" >&2; exit 1
  fi
  built=$(sha "$dir/target/wasm32v1-none/release/$wasm")

  stellar contract fetch --id "$id" --rpc-url "$RPC" --network-passphrase "$PASSPHRASE" -o "$TMP/$name.wasm" >/dev/null
  onchain=$(sha "$TMP/$name.wasm")

  if [ "$built" = "$onchain" ]; then mark=match; else mark=MISMATCH; fail=1; fi
  printf '%-10s %s  built from %-7s %s  on chain %s  %s\n' "$name" "$id" "$commit" "${built:0:16}" "${onchain:0:16}" "$mark"
done
exit $fail
