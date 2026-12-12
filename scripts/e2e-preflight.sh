#!/bin/sh
# Playwright validates webServer.url BEFORE running webServer.command and
# errors with reuseExistingServer:false, so stale listeners must be cleared
# here. The firebase emulator CLI is killed by Playwright at run end but its
# java child can survive and keep :8082/:9100/:9199 bound. test:rules shares
# the firestore port (8082) via firebase.json, so it runs this too.
#
# Only orphaned EMULATOR processes are killed. A port held by anything else is
# reported and left untouched, so an unrelated service is never terminated and
# the resulting emulator start failure stays visible as an infrastructure error.
set -u
PORTS="4400 8082 9100 9199 5001"
for p in $PORTS; do
  pids=$(lsof -nP -iTCP:$p -sTCP:LISTEN -t 2>/dev/null | sort -u)
  for pid in $pids; do
    cmd=$(ps -o command= -p "$pid" 2>/dev/null || true)
    case "$cmd" in
      *firebase*|*firestore*|*emulator*)
        echo "[preflight] freeing emulator port $p (pid $pid): $cmd"
        kill -9 "$pid" 2>/dev/null || true
        ;;
      *)
        echo "[preflight] port $p held by a NON-emulator process (pid $pid), left untouched: $cmd"
        ;;
    esac
  done
done
exit 0
