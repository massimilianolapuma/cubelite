#!/usr/bin/env bash
# Signs the updater artifacts of a release: writes <artifact>.sig beside each
# one, naming the version it was signed for. Run by the sign-updater job of
# release.yml, the only place that has the signing key.
#
# Only the file names below are signed. macOS is required; a Linux or Windows
# artifact that is not there (its build failed) is skipped with a warning, and
# make-latest-json.mjs then writes no manifest for the release.
#
# Usage: scripts/sign-updater.sh <directory with the artifacts>
# Environment:
#   TAG                        the release tag, vX.Y.Z; must be the app's version
#   TAURI_SIGNING_PRIVATE_KEY  the updater's private key
#   TAURI_CONF                 the app's configuration (tests)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI="$ROOT/apps/desktop/node_modules/.bin/tauri"
TAURI_CONF="${TAURI_CONF:-$ROOT/apps/desktop/src-tauri/tauri.conf.json}"
DIR="${1:?usage: sign-updater.sh <directory with the artifacts>}"

REQUIRED=CubeLite-Desktop-macOS.app.tar.gz
ARTIFACTS=(
  "$REQUIRED"
  CubeLite-Desktop-Linux.AppImage
  CubeLite-Desktop-Windows-setup.exe
)

fail() {
  echo "::error::$1"
  exit 1
}

[[ -n "${TAURI_SIGNING_PRIVATE_KEY:-}" ]] || fail "TAURI_SIGNING_PRIVATE_KEY is not set."

version="$(node -p 'JSON.parse(fs.readFileSync(process.argv[1], "utf8")).version' "$TAURI_CONF")"
[[ "v$version" == "${TAG:-}" ]] \
  || fail "tauri.conf.json has version $version, the release is ${TAG:-(no TAG)}; not signing."

[[ -f "$DIR/$REQUIRED" ]] || fail "$REQUIRED is missing; not signing."

# The updater looks a key up by the id both files carry. The CLI signs with any
# key, and with the wrong one every installed app would refuse the release.
same_key() { # same_key <signature file>
  node -e '
    const fs = require("fs");
    const id = (encoded) =>
      Buffer.from(Buffer.from(encoded, "base64").toString().split("\n")[1], "base64").toString("hex", 2, 10);
    const { pubkey } = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).plugins.updater;
    process.exit(id(pubkey) === id(fs.readFileSync(process.argv[2], "utf8")) ? 0 : 1);
  ' "$TAURI_CONF" "$1"
}

for name in "${ARTIFACTS[@]}"; do
  if [[ ! -f "$DIR/$name" ]]; then
    echo "::warning::$name is missing (its build failed); not signed, and the release will have no latest.json."
    continue
  fi
  # No terminal on stdin: the CLI then takes the key's password as empty
  # (or from TAURI_SIGNING_PRIVATE_KEY_PASSWORD) instead of asking for it.
  "$CLI" signer sign --app-version "$version" "$DIR/$name" < /dev/null
  same_key "$DIR/$name.sig" \
    || fail "The signing key does not belong to the pubkey in tauri.conf.json."
done
