#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
PORT="${S4_ENROLL_PORT:-20234}"
BIND="${S4_ENROLL_BIND:-172.18.0.1}"
PIDFILE="state/enroll.pid"
if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
  echo "pid $(cat "$PIDFILE")"
else
  echo "not running"
fi
curl -fsS "http://${BIND}:${PORT}/health" || true
echo
