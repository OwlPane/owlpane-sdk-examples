#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
# shellcheck source=../../_lib/dogfood-env.sh
source ../../_lib/dogfood-env.sh python
export OWLPANE_DOGFOOD_MODE="${OWLPANE_DOGFOOD_MODE:-rich}"
export OWLPANE_RUNTIME_METRICS="${OWLPANE_RUNTIME_METRICS:-1}"
[ -d .venv ] || python3 -m venv .venv
REQ=requirements.txt
if [ "${OWLPANE_SDK_SOURCE:-}" = "published" ]; then
  REQ=requirements-published.txt
fi
if [ "${OWLPANE_SDK_SOURCE:-}" = "published" ]; then
  if ! .venv/bin/python -c "import importlib.metadata as m, sys; sys.exit(0 if m.version('owlpane') == '${OWLPANE_SDK_VERSION}' else 1)" 2>/dev/null; then
    .venv/bin/pip install -q "owlpane==${OWLPANE_SDK_VERSION}"
  fi
elif ! .venv/bin/python -c "import owlpane" 2>/dev/null; then
  .venv/bin/pip install -q -r "$REQ"
fi
.venv/bin/python app.py
if command -v node >/dev/null 2>&1; then
  node ../../_lib/dogfood-emit-log.mjs || true
fi
