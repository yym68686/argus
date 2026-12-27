#!/bin/sh
set -eu

base="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
scripts="$base"
if [ -d "$base/scripts" ]; then scripts="$base/scripts"; fi
workspace="${APP_WORKSPACE:-/workspace}"
export CODEX_HOME="${CODEX_HOME:-$workspace/.codex}"

if [ "${1:-}" = "--listen" ]; then
    # SSH may start Codex before any gateway connection. Leave a broken
    # user config accessible for repair instead of crash-looping the Pod.
    if [ -n "${ARGUS_CODEX_OPENAI_PROXY_BASE_URL:-}" ]; then
        python3 "$scripts/seed_codex_config.py" "$CODEX_HOME" >&2 ||
            echo "Argus could not initialize the workspace Codex config" >&2
    fi
    exec python3 "$base/app_server_tcp_bridge.py"
fi

# A gateway request may arrive after the user edited the workspace.
# Preserve its separate shell home and keep stdout reserved for JSONL.
export HOME="${APP_HOME:-$workspace/.argus}"
mkdir -p "$workspace" "$HOME" "$CODEX_HOME"
python3 "$scripts/seed_codex_config.py" "$CODEX_HOME" >&2
python3 "$scripts/codex_log_maintenance.py" "$CODEX_HOME" >&2 || true

cd "$workspace"
# In the image, bypass the SSH launcher since we already prepared this home.
if [ -x /opt/codex/bin/codex ]; then
    exec /opt/codex/bin/codex app-server
fi
exec codex app-server
