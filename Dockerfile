FROM node:22-trixie-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    binutils bubblewrap ca-certificates curl git openssh-client procps \
    python-is-python3 python3 ripgrep \
    && rm -rf /var/lib/apt/lists/*

ARG CODEX_VERSION=0.174.0
RUN npm install -g "@openai/codex@${CODEX_VERSION}" && npm cache clean --force

ENV HOME=/workspace APP_HOME=/workspace/.argus APP_WORKSPACE=/workspace
WORKDIR /workspace
COPY --chmod=755 app_server_tcp_bridge.py run_app_server.sh scripts/seed_codex_config.py scripts/codex_log_maintenance.py /app/
EXPOSE 7777
CMD ["python3", "/app/app_server_tcp_bridge.py"]
