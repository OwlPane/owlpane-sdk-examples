#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
# shellcheck source=../../_lib/dogfood-env.sh
source ../../_lib/dogfood-env.sh go
export OWLPANE_DOGFOOD_MODE="${OWLPANE_DOGFOOD_MODE:-rich}"
export OWLPANE_RUNTIME_METRICS="${OWLPANE_RUNTIME_METRICS:-1}"
export OWLPANE_DOGFOOD_METRICS_SLEEP_SEC="${OWLPANE_DOGFOOD_METRICS_SLEEP_SEC:-8}"
if [ "${OWLPANE_SDK_SOURCE:-published}" = "published" ] && [ -x ./owlpane-dogfood-go ]; then
  ./owlpane-dogfood-go
else
  if [ "${OWLPANE_SDK_SOURCE:-published}" = "local" ] || [ -d "../../../sdk/packages/go" ]; then
    go mod edit -replace="github.com/OwlPane/owlpane-sdk/packages/go=../../../sdk/packages/go"
  else
    go mod edit -dropreplace="github.com/OwlPane/owlpane-sdk/packages/go" 2>/dev/null || true
    go mod edit -require="github.com/OwlPane/owlpane-sdk/packages/go@v${OWLPANE_SDK_VERSION}"
  fi
  go mod tidy
  go run .
fi
if command -v node >/dev/null 2>&1; then
  node ../../_lib/dogfood-emit-log.mjs || true
fi
