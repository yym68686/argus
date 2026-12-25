#!/bin/sh
set -eu

# The TCP bridge already validated and buffered the first request. Only JSONL
# belongs on stdout. Keep the historical workspace locations across upgrades.
base="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
workspace="${APP_WORKSPACE:-/workspace}"
export HOME="${APP_HOME:-$workspace/.argus}"
export CODEX_HOME="${CODEX_HOME:-$workspace/.codex}"
mkdir -p "$workspace" "$HOME" "$CODEX_HOME"
if [ -d "$base/scripts" ]; then base="$base/scripts"; fi
python3 "$base/seed_codex_config.py" "$CODEX_HOME" >&2
python3 "$base/codex_log_maintenance.py" "$CODEX_HOME" >&2 || true

cd "$workspace"
exec codex app-server
