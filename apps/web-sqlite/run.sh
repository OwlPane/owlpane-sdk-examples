#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
if [ -f "$ROOT/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  source "$ROOT/.env"
  set +a
fi
cd "$APP_DIR"
TARGET_SDK="$(cat "$ROOT/sdk-published.version" 2>/dev/null | tr -d '[:space:]' || echo "0.2.1")"
INSTALLED_SDK="$(node -p "require('./node_modules/@owlpane/node/package.json').version" 2>/dev/null || true)"
if [ ! -d node_modules ] || [ "$INSTALLED_SDK" != "$TARGET_SDK" ]; then
  npm install --no-audit --no-fund
fi
if [ ! -f dist/web/index.html ]; then
  npm run build:web
fi
exec npm start
