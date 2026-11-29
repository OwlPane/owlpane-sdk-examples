#!/usr/bin/env bash
# Foreground dogfood loop: demo-server (Node) + runtime ticker. Ctrl+C stops both.
# Not detached — use run-dogfood-loop-daemon.sh for background.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -f "$ROOT/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  source "$ROOT/.env"
  set +a
fi
# Support the common double-L spelling in local .env files.
export OWLPANE_INGEST_KEY_WEB_SQLITE="${OWLPANE_INGEST_KEY_WEB_SQLITE:-${OWLPANE_INGEST_KEY_WEB_SQLLITE:-${OWLPANE_INGEST_KEY_WEB_SQLLTE:-}}}"
# shellcheck source=./_lib/dogfood-sdk-source.sh
source "$ROOT/scripts/_lib/dogfood-sdk-source.sh"
export OWLPANE_API_URL="${OWLPANE_API_URL:-http://127.0.0.1:4100}"
export OWLPANE_INGEST_URL="${OWLPANE_INGEST_URL:-http://127.0.0.1:4318}"
export OWLPANE_ENVIRONMENT="${OWLPANE_ENVIRONMENT:-development}"
export OWLPANE_DOGFOOD_MODE="${OWLPANE_DOGFOOD_MODE:-rich}"
export DOGFOOD_RUNTIME_TICK_SEC="${DOGFOOD_RUNTIME_TICK_SEC:-45}"

if [ ! -f "$ROOT/.env" ] || ! grep -q '^OWLPANE_INGEST_KEY_NODE=owl_ing_' "$ROOT/.env" 2>/dev/null; then
  "$ROOT/scripts/onboard-dogfood.sh" --write-env
fi

chmod +x "$ROOT/scripts/run-dogfood-runtime-ticker.sh" "$ROOT"/apps/*/run.sh 2>/dev/null || true

# shellcheck source=./_lib/dogfood-target.sh
source "$ROOT/scripts/_lib/dogfood-target.sh"
dogfood_print_target

if dogfood_is_saas; then
  PF="$ROOT/scripts/saas-ingest-port-forward.sh"
  "$PF" start || true
  if ! "$PF" check 2>/dev/null; then
    "$PF" start
  fi
else
  export OWLPANE_INGEST_URL="${OWLPANE_INGEST_URL:-http://127.0.0.1:4318}"
  export OWLPANE_API_URL="${OWLPANE_API_URL:-http://127.0.0.1:4100}"
fi
if ! node "$ROOT/scripts/check-dogfood-cell.mjs"; then
  if dogfood_is_saas; then
    echo "[dogfood-foreground] SaaS preflight failed — fix remote Postgres / port-forward, or switch to LOCAL (.env.local.example)" >&2
  else
    echo "[dogfood-foreground] local preflight failed — start API (:4100), ingest (:4318), then ./scripts/onboard-dogfood.sh --write-env" >&2
  fi
  exit 1
fi

DEMO_PID=""
WEB_SQLITE_PID=""
cleanup() {
  echo ""
  for pid in "$WEB_SQLITE_PID" "$DEMO_PID"; do
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      # Kill direct child processes too (subshell pipelines do not forward SIGTERM on macOS).
      pkill -P "$pid" 2>/dev/null || true
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
}
trap cleanup EXIT INT TERM

echo "[dogfood-foreground] ingest ${OWLPANE_INGEST_URL} · env ${OWLPANE_ENVIRONMENT} · tick every ${DOGFOOD_RUNTIME_TICK_SEC}s"
echo "[dogfood-foreground] starting demo-server → ${OWLPANE_INGEST_URL} (http://127.0.0.1:4399)"
(
  "$ROOT/apps/demo-server/run.sh" 2>&1 | while IFS= read -r line; do
    printf '[demo-server] %s\n' "$line"
  done
) &
DEMO_PID=$!

for _ in $(seq 1 20); do
  if curl -sf "http://127.0.0.1:4399/demo" >/dev/null 2>&1; then
    echo "[dogfood-foreground] demo-server ready (pid $DEMO_PID)"
    break
  fi
  sleep 1
done

if [ -n "${OWLPANE_INGEST_KEY_WEB_SQLITE:-}" ] && [ -x "$ROOT/apps/web-sqlite/run.sh" ]; then
  WEB_PORT="${WEB_SQLITE_PORT:-4410}"
  echo "[dogfood-foreground] starting web-sqlite (Browser + SQLite/Node) → http://127.0.0.1:${WEB_PORT}"
  (
    WEB_SQLITE_PORT="$WEB_PORT" "$ROOT/apps/web-sqlite/run.sh" 2>&1 | while IFS= read -r line; do
      printf '[web-sqlite] %s\n' "$line"
    done
  ) &
  WEB_SQLITE_PID=$!
  for _ in $(seq 1 20); do
    if curl -sf "http://127.0.0.1:${WEB_PORT}/api/health" >/dev/null 2>&1; then
      echo "[dogfood-foreground] web-sqlite ready (pid $WEB_SQLITE_PID)"
      break
    fi
    sleep 1
  done
fi

echo "[dogfood-foreground] runtime ticker (Ctrl+C to stop)"
# Do not use exec here so trap cleanup stops demo-server and web-sqlite on Ctrl+C.
"$ROOT/scripts/run-dogfood-runtime-ticker.sh"
