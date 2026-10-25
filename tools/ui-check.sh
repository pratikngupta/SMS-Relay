#!/usr/bin/env bash
# Run the dashboard UI checks against a throwaway copy of the relay, never against the real
# working directory (the real one holds live SMTP credentials and the real archive).
#
#   tools/ui-check.sh                              # every case in tests/ui/cases.mjs
#   ONLY=inbox-loads,rules-loads tools/ui-check.sh
#   DEVICES=0 tools/ui-check.sh                    # seed no phones
#   SHOTS=/tmp/shots tools/ui-check.sh             # write a PNG of every case for the visual pass
#   PORT=8765 CDP_PORT=9223 CHROME=/path/to/chrome tools/ui-check.sh
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${PORT:-8765}"
CDP_PORT="${CDP_PORT:-9223}"
DEVICES="${DEVICES:-2}"
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
PYTHON="${PYTHON:-$REPO/.venv/bin/python}"

T=$(mktemp -d)
SERVER_PID=""
CHROME_PID=""
status=0

cleanup() {
  # Chrome first: closing its open SSE stream lets uvicorn shut down cleanly.
  for pid in "$CHROME_PID" "$SERVER_PID"; do
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done
      kill -9 "$pid" 2>/dev/null || true
    fi
  done
  rm -rf "$T"
}
trap cleanup EXIT

if [ ! -x "$PYTHON" ]; then echo "ui-check: python not found at $PYTHON (set PYTHON)" >&2; exit 1; fi
if [ ! -x "$CHROME" ]; then echo "ui-check: Chrome not found at $CHROME (set CHROME)" >&2; exit 1; fi

# A server already on the port — the real relay, or a relay left behind by a crashed run —
# would answer the health check and the seed would write into it. Fail before that happens.
if curl -sf "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
  echo "ui-check: something is already answering /api/health on port $PORT; pick another PORT" >&2
  exit 1
fi

cp -R "$REPO"/main.py "$REPO"/app "$REPO"/static "$T"/

cd "$T"
# A wrapper shell rather than the raw process: it translates SIGTERM into a bounded
# shutdown of the relay, so teardown never leaves a stray server on the port and bash
# never prints a "Terminated: 15" job notice in the middle of the results.
UI_PYTHON="$PYTHON" UI_LOG="$T/server.log" SMS_API_TOKEN=tokA SMS_ADMIN_TOKEN=adm SMS_PORT="$PORT" bash -c '
  trap "kill -TERM \$child 2>/dev/null; sleep 3; kill -9 \$child 2>/dev/null; exit 0" TERM
  "$UI_PYTHON" main.py >"$UI_LOG" 2>&1 &
  child=$!
  wait $child
' &
SERVER_PID=$!

ready=""
for _ in $(seq 1 60); do
  if curl -sf "http://127.0.0.1:$PORT/api/health" >/dev/null; then ready="yes"; break; fi
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "ui-check: the relay exited before it became healthy:" >&2
    tail -20 "$T/server.log" >&2
    exit 1
  fi
  sleep 0.25
done
if [ -z "$ready" ]; then
  echo "ui-check: the relay never answered /api/health on port $PORT" >&2
  tail -20 "$T/server.log" >&2
  exit 1
fi

DEVICES="$DEVICES" "$REPO/tools/seed.sh" "http://127.0.0.1:$PORT" tokA

# A fresh --user-data-dir per run: a reused profile serves stale assets from the service worker.
# Wrapped like the server so teardown does not print a shell job-termination notice.
UI_CHROME="$CHROME" UI_CDP_PORT="$CDP_PORT" UI_CHROME_LOG="$T/chrome.log" UI_USER_DATA="$T/chrome" bash -c '
  trap "kill -TERM \$child 2>/dev/null; sleep 2; kill -9 \$child 2>/dev/null; exit 0" TERM
  "$UI_CHROME" --headless=new --remote-debugging-port="$UI_CDP_PORT" --user-data-dir="$UI_USER_DATA" \
    --no-sandbox --disable-gpu about:blank >"$UI_CHROME_LOG" 2>&1 &
  child=$!
  wait $child
' &
CHROME_PID=$!

ready=""
for _ in $(seq 1 40); do
  if curl -sf "http://127.0.0.1:$CDP_PORT/json/list" | grep -q webSocketDebuggerUrl; then ready="yes"; break; fi
  sleep 0.25
done
if [ -z "$ready" ]; then
  echo "ui-check: Chrome never opened a DevTools endpoint on port $CDP_PORT" >&2
  tail -20 "$T/chrome.log" >&2
  exit 1
fi

args=(--base "http://127.0.0.1:$PORT" --cdp "http://127.0.0.1:$CDP_PORT" --devices "$DEVICES")
if [ -n "${ONLY:-}" ]; then args+=(--only "$ONLY"); fi
if [ -n "${SHOTS:-}" ]; then args+=(--shots "$SHOTS"); fi

node "$REPO/tools/ui-check.mjs" "${args[@]}" || status=$?

if [ "$status" -ne 0 ]; then
  echo "--- relay log (last 20 lines) ---" >&2
  tail -20 "$T/server.log" >&2
fi

exit "$status"
