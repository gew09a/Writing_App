#!/bin/sh
# One-time setup on a Linux computer: fetches the app shell (Electron) into ./runtime
#   ./setup.sh           download the app shell if it is not here yet
#   ./setup.sh sandbox   give the window's sandbox helper the permission it needs
set -e
cd "$(dirname "$0")"
VER=45.7.0
HELPER=runtime/chrome-sandbox

# True when the helper is already owned by root with the setuid bit.
helper_ready() {
  [ -f "$HELPER" ] && [ "$(stat -c '%u' "$HELPER" 2>/dev/null)" = 0 ] && [ -u "$HELPER" ]
}

# True when this system is known to refuse the sandbox to an unpacked app.
sandbox_restricted() {
  [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ] && return 0
  [ "$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null)" = 0 ] && return 0
  [ "$(cat /proc/sys/user/max_user_namespaces 2>/dev/null)" = 0 ] && return 0
  return 1
}

# The two commands that switch the sandbox on. They need your password (sudo).
set_helper() {
  [ -f "$HELPER" ] || { echo "The app shell is not installed yet. Run ./setup.sh first."; return 1; }
  helper_ready && { echo "The sandbox helper already has its permission."; return 0; }
  echo "Giving the sandbox helper its permission. This runs:"
  echo "  sudo chown root:root $HELPER"
  echo "  sudo chmod 4755 $HELPER"
  if sudo chown root:root "$HELPER" && sudo chmod 4755 "$HELPER"; then
    echo "Done. The app now starts with its sandbox on."
  else
    echo "That did not go through, so nothing changed. The app still starts; it says so and opens without the sandbox."
    return 1
  fi
}

if [ "$1" = "sandbox" ]; then set_helper; exit $?; fi

if [ -x runtime/electron ]; then
  echo "The app shell is already installed."
else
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
  echo "Installed."
fi

if sandbox_restricted && ! helper_ready; then
  echo
  echo "This system does not let an unpacked app start its window sandbox by itself."
  echo "The app works either way: without the step below it opens with the sandbox off."
  if [ -t 0 ]; then
    printf "Switch the sandbox on now? It needs your password once. [y/N] "
    read -r ANSWER || ANSWER=n
    case "$ANSWER" in y|Y|yes|Yes|YES) set_helper || true ;; *) echo "Left as it is. Run ./setup.sh sandbox any time to switch it on." ;; esac
  else
    echo "Run ./setup.sh sandbox to switch it on."
  fi
fi
echo "Start the app with ./writing-app.sh"
