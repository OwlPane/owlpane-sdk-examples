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
if [ ! -d node_modules ]; then
  npm install --no-audit --no-fund
fi
if [ ! -f dist/web/index.html ]; then
  npm run build:web
fi
exec npm start
