FROM node:22-trixie-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    binutils bubblewrap ca-certificates curl git openssh-client procps \
    python-is-python3 python3 ripgrep \
    && rm -rf /var/lib/apt/lists/*

ARG CODEX_VERSION=0.180.0
RUN npm install -g --prefix /opt/codex "@openai/codex@${CODEX_VERSION}" && npm cache clean --force \
    && /opt/codex/bin/codex --version | grep -Fx "codex-cli ${CODEX_VERSION}"

ENV HOME=/workspace APP_HOME=/workspace/.argus APP_WORKSPACE=/workspace
# Managed SSH sets HOME from the account database. Keep login shells and
# the gateway on the same mounted workbench without running an SSH daemon.
RUN sed -i '/^root:/s|:/root:|:/workspace:|' /etc/passwd \
    && test "$(getent passwd root | cut -d: -f6)" = "$HOME"
WORKDIR /workspace
COPY --chmod=755 app_server_tcp_bridge.py run_app_server.sh scripts/seed_codex_config.py scripts/codex_log_maintenance.py /app/
COPY --chmod=755 scripts/codex-entrypoint.sh /usr/local/bin/codex
EXPOSE 7777
CMD ["/app/run_app_server.sh", "--listen"]
