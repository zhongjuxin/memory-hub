#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
umask 077
PORT="${S4_BFF_PORT:-20237}"
BIND="${S4_BFF_BIND:-172.18.0.1}"
PIDFILE="state/team-bff.pid"
LOGFILE="evidence/S4-9-4C-BFF.log"
mkdir -p state evidence

if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
  echo "already running pid $(cat "$PIDFILE")"
  exit 0
fi

python3 services/s4-9-4-team-bff.py --check >/dev/null
: > "$LOGFILE"
chmod 600 "$LOGFILE"

nohup python3 services/s4-9-4-team-bff.py >> "$LOGFILE" 2>&1 &
PID=$!
echo "$PID" > "$PIDFILE"
chmod 600 "$PIDFILE"

for _ in $(seq 1 50); do
  if curl -fsS "http://${BIND}:${PORT}/health" >/dev/null 2>&1; then
    echo "started pid ${PID} bind ${BIND} port ${PORT}"
    exit 0
  fi
  sleep 0.2
done

echo "failed to start; see ${LOGFILE}" >&2
exit 1
