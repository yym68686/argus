#!/bin/sh
set -eu

# Managed SSH starts Codex independently of the gateway's TCP bridge.
workspace="${APP_WORKSPACE:-/workspace}"
home="${CODEX_HOME:-${HOME:-$workspace}/.codex}"
case "${1:-}" in
    --version|-V|--help|-h) ;;
    *)
        if [ "$home" = "$workspace/.codex" ] && [ -n "${ARGUS_CODEX_OPENAI_PROXY_BASE_URL:-}" ]; then
            if [ -f "$home/config.toml" ]; then
                python3 /app/seed_codex_config.py "$home" --catalog-only >&2
            else
                python3 /app/seed_codex_config.py "$home" >&2
            fi
        fi
        ;;
esac
exec /opt/codex/bin/codex "$@"
