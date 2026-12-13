#!/bin/sh
# One-time setup on a Linux computer: fetches the app shell (Electron) into ./runtime
set -e
cd "$(dirname "$0")"
VER=45.7.0
[ -x runtime/electron ] && { echo "The app shell is already installed. Start the app with ./writing-app.sh"; exit 0; }
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) ARCH=linux-x64; SHA=12d485d751fd7b301898d7186704f8826e639d9d246be12edc7f3bb0090e768d ;;
  Linux-aarch64) ARCH=linux-arm64; SHA=34f0aa414768e9703a00dc64fcd9e318ed4a65fa182e4ccac5e6b2e86c1121a8 ;;
  *) echo "This script covers Linux on x64 and arm64. On Windows use Setup.bat."; exit 1 ;;
esac
ZIP="electron-v$VER-$ARCH.zip"
URL="https://github.com/electron/electron/releases/download/v$VER/$ZIP"
TMP="${TMPDIR:-/tmp}/$ZIP"
echo "Downloading the app shell (Electron $VER, about 115 MB) from $URL"
curl -L --fail --progress-bar -o "$TMP" "$URL"
echo "$SHA  $TMP" | sha256sum -c - >/dev/null || { echo "The download does not match its expected checksum, so it was not installed."; rm -f "$TMP"; exit 1; }
mkdir -p runtime
if command -v unzip >/dev/null 2>&1; then unzip -q -o "$TMP" -d runtime; else python3 -m zipfile -e "$TMP" runtime; fi
chmod +x runtime/electron runtime/chrome-sandbox runtime/chrome_crashpad_handler 2>/dev/null || true
rm -f "$TMP"
echo "Done. Start the app with ./writing-app.sh"
