#!/usr/bin/env bash
# Self-test for sign-updater.sh, with the real Tauri CLI, a key pair made for
# the run and dummy artifacts. Needs `pnpm install`.
# Usage: scripts/sign-updater.test.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SIGN="$ROOT/scripts/sign-updater.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
failures=0

MAC=CubeLite-Desktop-macOS.app.tar.gz
LINUX=CubeLite-Desktop-Linux.AppImage
WINDOWS=CubeLite-Desktop-Windows-setup.exe

fails() { ! "$@"; }

check() { # check <description> <command...>
  local what="$1"
  shift
  if "$@"; then
    echo "ok   $what"
  else
    echo "FAIL $what"
    failures=$((failures + 1))
  fi
}

new_key() { # new_key <file>: writes <file> and <file>.pub, with no password
  "$ROOT/apps/desktop/node_modules/.bin/tauri" signer generate --ci -w "$1" > "$TMP/generate.log" 2>&1
}

write_conf() { # write_conf <file> <version> <public key file>
  printf '{"version":"%s","plugins":{"updater":{"pubkey":"%s"}}}\n' "$2" "$(cat "$3")" > "$1"
}

new_assets() { # new_assets <dir> <name...>
  local dir="$1" name
  shift
  mkdir -p "$dir"
  for name in "$@"; do echo "dummy $name" > "$dir/$name"; done
}

sign() { # sign <dir> <tag> [extra env...]
  local dir="$1" tag="$2"
  shift 2
  env TAURI_SIGNING_PRIVATE_KEY="$(cat "$TMP/key")" TAURI_CONF="$TMP/conf.json" TAG="$tag" \
    "$@" "$SIGN" "$dir" > "$TMP/sign.log" 2>&1
}

signed_for() { # signed_for <file> <version>: the signature names that version
  node -e '
    const text = Buffer.from(require("fs").readFileSync(process.argv[1] + ".sig", "utf8"), "base64").toString();
    process.exit(text.split("\n")[2].endsWith("\tversion:" + process.argv[2]) ? 0 : 1);
  ' "$1" "$2"
}

no_sig() { ! ls "$1"/*.sig > /dev/null 2>&1; }

manifest() { # manifest <dir>
  node "$ROOT/scripts/make-latest-json.mjs" --dir "$1" --tag v9.9.9 --repo example/example \
    --out "$TMP/latest.json" > "$TMP/manifest.log" 2>&1
}

new_key "$TMP/key"
new_key "$TMP/other-key"
write_conf "$TMP/conf.json" 9.9.9 "$TMP/key.pub"

new_assets "$TMP/all" "$MAC" "$LINUX" "$WINDOWS" CubeLite-Desktop-macOS.dmg CubeLite-Desktop-Linux.deb
check "all platforms: signs" sign "$TMP/all" v9.9.9
for name in "$MAC" "$LINUX" "$WINDOWS"; do
  check "all platforms: $name is signed for 9.9.9" signed_for "$TMP/all/$name" 9.9.9
done
check "the other assets are not signed" test ! -e "$TMP/all/CubeLite-Desktop-macOS.dmg.sig"
check "all platforms: make-latest-json accepts the result" manifest "$TMP/all"
check "the manifest announces the signed version" grep -q '"version": "9.9.9"' "$TMP/latest.json"

new_assets "$TMP/no-linux" "$MAC" "$WINDOWS"
check "no Linux build: signs the others" sign "$TMP/no-linux" v9.9.9
check "no Linux build: macOS is signed" test -s "$TMP/no-linux/$MAC.sig"
check "no Linux build: Windows is signed" test -s "$TMP/no-linux/$WINDOWS.sig"
check "no Linux build: no signature for it" test ! -e "$TMP/no-linux/$LINUX.sig"
check "no Linux build: a warning names it" grep -q "::warning::.*$LINUX" "$TMP/sign.log"
check "no Linux build: make-latest-json writes no manifest" fails manifest "$TMP/no-linux"

new_assets "$TMP/no-mac" "$LINUX" "$WINDOWS"
check "no macOS build: fails" fails sign "$TMP/no-mac" v9.9.9
check "no macOS build: signs nothing" no_sig "$TMP/no-mac"
check "no macOS build: says so" grep -q "::error::.*$MAC" "$TMP/sign.log"

new_assets "$TMP/tag" "$MAC" "$LINUX" "$WINDOWS"
check "a tag of another version: fails" fails sign "$TMP/tag" v9.9.10
check "a tag of another version: signs nothing" no_sig "$TMP/tag"
check "a tag of another version: says so" grep -q "::error::.*9.9.9.*v9.9.10" "$TMP/sign.log"

check "no key: fails" fails sign "$TMP/tag" v9.9.9 TAURI_SIGNING_PRIVATE_KEY=
check "no key: says so" grep -q "::error::TAURI_SIGNING_PRIVATE_KEY" "$TMP/sign.log"

check "a key that is not the app's: fails" fails \
  sign "$TMP/tag" v9.9.9 TAURI_SIGNING_PRIVATE_KEY="$(cat "$TMP/other-key")"
check "a key that is not the app's: says so" grep -q "::error::.*pubkey" "$TMP/sign.log"

if ((failures > 0)); then
  echo "$failures check(s) failed"
  exit 1
fi
echo "all checks passed"
