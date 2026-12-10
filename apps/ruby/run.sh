#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
# Bundler 4 + modern OTel gems need Ruby ≥ 3; prefer Homebrew Ruby over macOS system 2.6.
for rb in /opt/homebrew/opt/ruby/bin /usr/local/opt/ruby/bin; do
  if [ -x "$rb/ruby" ]; then
    export PATH="$rb:$PATH"
    break
  fi
done
# shellcheck source=../../_lib/dogfood-env.sh
source ../../_lib/dogfood-env.sh ruby
export OWLPANE_DOGFOOD_MODE="${OWLPANE_DOGFOOD_MODE:-rich}"
# Avoid stale Gemfile.lock BUNDLED WITH failing after Homebrew Ruby upgrades.
BUNDLER_VER="$(ruby -rbundler -e 'print Bundler::VERSION' 2>/dev/null || true)"
BUNDLE_CMD=(bundle)
if [ -n "$BUNDLER_VER" ]; then
  BUNDLE_CMD=(ruby -S "bundle" "_${BUNDLER_VER}_")
fi
"${BUNDLE_CMD[@]}" config set --local path vendor/bundle
"${BUNDLE_CMD[@]}" install --quiet
"${BUNDLE_CMD[@]}" exec ruby app.rb
if command -v node >/dev/null 2>&1; then
  node ../../_lib/dogfood-emit-log.mjs || true
fi
