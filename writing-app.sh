#!/bin/sh
# Opens Writing App in its own window (Linux). Run ./setup.sh once first.
cd "$(dirname "$0")" || exit 1
[ -x runtime/electron ] || { echo "Run ./setup.sh first."; exit 1; }

# The window's sandbox needs help from the system, and some systems (Ubuntu
# 23.10 and later among them) refuse it to an app that was simply unpacked into
# a folder. The app then stops before its window opens. So: start normally,
# and if the sandbox is what stopped it, say so and start again without it.
# "./setup.sh sandbox" switches the sandbox on for good.
for a in "$@"; do
  [ "$a" = "--no-sandbox" ] && exec runtime/electron . "$@"
done

ERR=$(mktemp "${TMPDIR:-/tmp}/writing-app.XXXXXX") || exec runtime/electron . "$@"
trap 'rm -f "$ERR"' EXIT
trap 'exit 130' INT TERM HUP
START=$(date +%s)
runtime/electron . "$@" 2>"$ERR"
CODE=$?
[ "$CODE" -eq 0 ] && exit 0

if [ $(( $(date +%s) - START )) -lt 20 ] && grep -qi 'sandbox' "$ERR"; then
  rm -f "$ERR"
  trap - EXIT
  cat <<'NOTE'
Writing App: this system would not let the window's sandbox start, so the app
is opening without it. The app only ever loads its own page from this computer
and blocks every outside address, so there is little here for it to guard.
To switch the sandbox on for good, close the app and run:  ./setup.sh sandbox
NOTE
  exec runtime/electron . --no-sandbox "$@"
fi

cat "$ERR" >&2
exit "$CODE"
