# Argus

Argus is a small gateway for persistent Codex workspaces.

A user creates a Session and gets one Fugue-managed Pod with one durable workspace. Argus handles authentication, Session ownership, WebSocket transport, and the model proxy. Codex handles threads, history, files, shell commands, and tool calls. Fugue handles Pod lifecycle, CPU and memory limits, storage quotas, placement, migration, and network isolation.

Argus does not run an Agent scheduler. It has no heartbeat, cron, system-event consumer, memory synchronizer, persona injector, MCP server, Telegram integration, Node Host, SSH server, or Docker runtime provisioner.

## Architecture

```text
client -> Argus Gateway -> Fugue -> Session Pod
                                      |- Codex app-server
                                      |- development tools
                                      `- persistent /workspace
```

The gateway forwards Codex JSON-RPC messages over `/ws`. A Session is created on the first connection without a `session` query parameter. Reconnect with `?session=<id>` to use the same workspace. The gateway never starts a turn without a client request.

## Fugue deployment

The [manifest](./fugue.yaml) defines the gateway, PostgreSQL, a runtime image source and the web frontend. For a new deployment, copy the comment-only [.env.fugue.example](./.env.fugue.example) to a private `.env.fugue` and configure the gateway. Pass `--service-env-file gateway=.env.fugue` to Fugue's source import. Keep shared environment settings empty. The manifest points to the example to prevent a CLI fallback to the local Docker `.env`. Keep the runtime's TCP port 7777 private.

The gateway needs these values from the deployment environment.

- `ARGUS_FUGUE_BASE_URL`
- `ARGUS_FUGUE_TOKEN`
- `ARGUS_FUGUE_PROJECT_ID`
- `ARGUS_FUGUE_GATEWAY_COMPOSE_SERVICE=gateway`
- `ARGUS_FUGUE_RUNTIME_COMPOSE_SERVICE=runtime`
- `ARGUS_FUGUE_HOME_PATH=/data/argus`

`ARGUS_OPENAI_TOKEN` or `ARGUS_TOKEN` is used to derive a Session-scoped model proxy token. Bind the upstream model key only to the gateway. Set an invitation code or disable registration before making a shared model channel public.

## Codex over managed SSH

For a Session with a Fugue managed SSH endpoint, use the SSH host configured by Fugue in Codex Desktop. The runtime uses `/workspace` as the login home and prepares the model provider before the first WebSocket connection. SSH and the gateway both use `/workspace/.codex` for configuration and history. The Pod only listens for the internal gateway connection on port 7777. Updating the runtime image does not enable SSH access for a Session.

## Upgrades

Keep the current database, state directory, signing keys and encryption key. Existing account, Session, workspace and model bindings are read in place. Legacy automation data stays inert. Unmapped apps are left alone. The gateway only continues explicit pending deletions with a pinned identity. Review old integrations, global environment bindings and the images of existing Pods separately. A new build source affects newly provisioned Pods.

At startup the new runtime preserves `/workspace/.codex` and user files. It archives an unmodified, known Argus `AGENTS.md` as `.argus-legacy-instructions-<sha256>.md` on the same volume and removes the exact legacy Argus MCP table from the Codex configuration. Modified instructions and user-defined tools remain. Existing threads retain their history. Start a new thread for fresh context.

## Local development and checks

Copy `.env.example` to `.env` for local use only. Run `docker compose up --build` to serve the workbench on localhost:3000 and the gateway on localhost:8080. Creating a real Pod requires a separate Fugue development project, a runtime image and private connectivity between the gateway and Pods. Compose uses its own development volume.

Use Python 3.12 or later and Node 22. Unit tests use temporary local state. The optional smoke test needs Codex CLI 0.174.0 on PATH. It starts a real gateway, TCP bridge and Codex process against local Fugue fixtures and a simulated streaming model, then reopens the saved thread.

```bash
python3 -m pip install -r tests/requirements.txt
python3 -m unittest discover -s tests
python3 -m tests.codex_smoke
cd apps/web
npm ci
npx playwright install chromium firefox webkit
npm run check:ui
npm run typecheck
npm run lint
npm run build
npm run test:e2e
```

## Client protocol

See [REMOTE_CLIENT_GUIDE.md](./REMOTE_CLIENT_GUIDE.md) for the minimal HTTP and WebSocket contract.

## Fugue Sandbox

Sessions created from an app or Compose template use POST /v1/sandboxes with a stable session key. Grant the gateway app.read, app.write and app.deploy for the project and keep the existing file and deletion permissions. New workspaces request a size and mount directory. Fugue allocates an isolated volume using the project runtime and its storage policy. Only set ARGUS_FUGUE_RUNTIME_ID for explicit placement. Legacy class, mode and shared subpath settings are ignored. The returned workspace ID is the durable App ID. Reconnect uses that ID. Disconnect leaves the workspace intact. Existing App sessions and explicitly configured static images remain supported. Failed Sandbox requests never trigger a second import or rebuild.
