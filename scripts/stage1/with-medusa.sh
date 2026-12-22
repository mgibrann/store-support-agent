#!/bin/sh
# Runs a command with Medusa running, and stops Medusa again if this script started it.
cd "$(dirname "$0")/../.." || exit 1
started=""
if ! curl -sf -m 3 http://localhost:9000/health >/dev/null; then
  (cd infra/medusa/app && exec pnpm dev >"${TMPDIR:-/tmp}/ssa-medusa.log" 2>&1) &
  started=$!
  for _ in $(seq 1 60); do curl -sf -m 3 http://localhost:9000/health >/dev/null && break; sleep 1; done
fi
"$@"
status=$?
if [ -n "$started" ]; then
  pid=$(lsof -nP -t -iTCP:9000 -sTCP:LISTEN)
  [ -n "$pid" ] && kill $pid
  kill "$started" 2>/dev/null
fi
exit $status
