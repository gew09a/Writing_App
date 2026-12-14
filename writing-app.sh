#!/bin/sh
# Opens Writing App in its own window (Linux). Run ./setup.sh once first.
cd "$(dirname "$0")"
[ -x runtime/electron ] || { echo "Run ./setup.sh first."; exit 1; }
# If the window does not appear and the message mentions the "sandbox", your
# system restricts it for unpacked apps (Ubuntu 24.04 does). Either run
#   ./writing-app.sh --no-sandbox
# or give the helper its permission once:
#   sudo chown root runtime/chrome-sandbox && sudo chmod 4755 runtime/chrome-sandbox
exec runtime/electron . "$@"
