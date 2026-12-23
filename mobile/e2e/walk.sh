#!/usr/bin/env bash
# Walks through the installed app on a simulator or emulator, with a picture of each screen: all of
# it, then in large text, then with no connection (it stops the servers).
# walk.sh ios|android DEVICE SERVERS_PID
set -uo pipefail
cd "$(dirname "$0")"
system=$1 device=$2 servers=$3 failed=0
walk() { maestro --device "$device" test --test-output-dir "../../out/$1" "flows/$1.yaml" || failed=1; }

walk app
if [ "$system" = ios ]; then
  xcrun simctl ui "$device" content_size accessibility-medium
else
  adb -s "$device" shell settings put system font_scale 1.6
fi
walk large-text
kill "$servers"
walk offline
exit $failed
