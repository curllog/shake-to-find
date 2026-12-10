#!/usr/bin/env bash
# Pack and install the extension for the current user.
set -euo pipefail
cd "$(dirname "$0")"

UUID="shake-to-find@curllog"
OUT="$(mktemp -d)"

# pack compiles the settings schema and bundles the files.
gnome-extensions pack --force --extra-source=detector.js --extra-source=cursortheme.js --out-dir="$OUT" .
gnome-extensions install --force "$OUT/$UUID.shell-extension.zip"
rm -rf "$OUT"

echo
echo "Installed $UUID."
echo "On Wayland, log out and back in once, then run:"
echo "  gnome-extensions enable $UUID"
