#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
PIDFILE="state/team-bff.pid"
if [ ! -f "$PIDFILE" ]; then
  echo "not running"
  exit 0
fi
PID="$(cat "$PIDFILE")"
if kill -0 "$PID" 2>/dev/null; then
  kill "$PID"
  for _ in $(seq 1 50); do
    if ! kill -0 "$PID" 2>/dev/null; then
      break
    fi
    sleep 0.1
  done
  if kill -0 "$PID" 2>/dev/null; then
    kill -9 "$PID"
  fi
fi
rm -f "$PIDFILE"
echo "stopped"
