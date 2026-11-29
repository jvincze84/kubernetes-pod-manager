#!/usr/bin/env bash
# Letölti az xterm.js-t (MIT) a web/vendor/xterm alá, rögzített verzióval és SHA256 ellenőrzéssel.
# Nincs build lépés: az UMD buildeket másoljuk be. Futtatás: scripts/vendor-xterm.sh
set -euo pipefail
cd "$(dirname "$0")/.."

XTERM_VERSION=5.5.0
XTERM_SHA256=bd954fa721872170188cc5d7e83e88db3c83c9a18a4e8d24c2783d26491f59d2
FIT_VERSION=0.10.0
FIT_SHA256=917ac44972453d5eed52edc1e50260c76398ce48cf2290c2e60671102bba0b33

DEST=web/vendor/xterm
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
mkdir -p "$DEST"

fetch() { # név verzió sha256
  local f="$TMP/$1.tgz"
  curl -sfL -o "$f" "https://registry.npmjs.org/@xterm/$1/-/$1-$2.tgz"
  echo "$3  $f" | sha256sum -c - >/dev/null || { echo "SHA256 mismatch: $1@$2"; exit 1; }
  mkdir -p "$TMP/$1" && tar xzf "$f" -C "$TMP/$1"
}
fetch xterm "$XTERM_VERSION" "$XTERM_SHA256"
fetch addon-fit "$FIT_VERSION" "$FIT_SHA256"

cp "$TMP/xterm/package/lib/xterm.js"        "$DEST/xterm.js"
cp "$TMP/xterm/package/css/xterm.css"       "$DEST/xterm.css"
cp "$TMP/xterm/package/LICENSE"             "$DEST/LICENSE"
cp "$TMP/addon-fit/package/lib/addon-fit.js" "$DEST/addon-fit.js"
echo "xterm $XTERM_VERSION + addon-fit $FIT_VERSION -> $DEST"
