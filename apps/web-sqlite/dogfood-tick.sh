#!/usr/bin/env bash
# Single dogfood traffic burst against the full-stack Browser + SQLite/Node app (apps/web-sqlite).
# Reuses a running server on WEB_SQLITE_URL (default :4410), or starts an ephemeral one for the burst.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
if [ -f "$ROOT/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  source "$ROOT/.env"
  set +a
fi
export OWLPANE_INGEST_KEY_WEB_SQLITE="${OWLPANE_INGEST_KEY_WEB_SQLITE:-${OWLPANE_INGEST_KEY_WEB_SQLLITE:-${OWLPANE_INGEST_KEY_WEB_SQLLTE:-}}}"
if [ -z "${OWLPANE_INGEST_KEY_WEB_SQLITE:-}" ] && [ -z "${OWLPANE_INGEST_KEY_NODE:-}" ]; then
  echo "[web-sqlite] skipping: OWLPANE_INGEST_KEY_WEB_SQLITE is not set" >&2
  exit 0
fi
PORT="${WEB_SQLITE_PORT:-4410}"
URL="${WEB_SQLITE_URL:-http://127.0.0.1:${PORT}}"
cd "$APP_DIR"
TARGET_SDK="$(cat "$ROOT/sdk-published.version" 2>/dev/null | tr -d '[:space:]' || echo "0.2.1")"
INSTALLED_SDK="$(node -p "require('./node_modules/@owlpane/node/package.json').version" 2>/dev/null || true)"
if [ ! -d node_modules ] || [ "$INSTALLED_SDK" != "$TARGET_SDK" ]; then
  npm install --no-audit --no-fund
fi
if [ ! -f dist/web/index.html ]; then
  npm run build:web
fi

SERVER_PID=""
cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

if ! curl -sf "${URL}/api/health" >/dev/null 2>&1; then
  WEB_SQLITE_PORT="$PORT" npm start >/tmp/owlpane-web-sqlite-tick.log 2>&1 &
  SERVER_PID=$!
  for _ in $(seq 1 20); do
    if curl -sf "${URL}/api/health" >/dev/null 2>&1; then break; fi
    sleep 0.5
  done
fi

WEB_SQLITE_URL="$URL" npm run seed
