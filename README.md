# Argus

Argus is a small gateway for persistent Codex workspaces.

A user creates a Session and gets one Fugue-managed Pod with one durable workspace. Argus handles authentication, Session ownership, WebSocket transport, and the model proxy. Codex handles threads, history, files, shell commands, and tool calls. Fugue handles Pod lifecycle, CPU and memory limits, storage quotas, placement, migration, and network isolation.

Argus does not run an Agent scheduler. It has no heartbeat, cron, system-event consumer, memory synchronizer, persona injector, MCP server, Node Host, SSH server, or Docker runtime provisioner.

## Architecture

```text
client -> Argus Gateway -> Fugue -> Session Pod
                                      |- Codex app-server
                                      |- development tools
                                      `- persistent /workspace
```

The gateway forwards Codex JSON-RPC messages over `/ws`. A Session is created on the first connection without a `session` query parameter. Reconnect with `?session=<id>` to use the same workspace. The gateway never starts a turn without a client request.

## Console and Telegram

The workbench stays at `/workbench`. Sign in to see `/dashboard`, `/my-sessions` and `/api-keys`. Custom model channels use public HTTPS endpoints. Administrators can also open `/users`, `/session-fleet`, `/usage` and `/settings`. The gateway checks roles on each protected request.

**All Sessions** shows current workspace disk use, CPU and memory from Fugue. **Users** totals these measurements by owner. **Platform overview** shows totals across all sessions, including unowned ones. User and time filters only affect the usage records below. Refresh to update. A dash indicates an unavailable measurement. A fraction such as (2/3) means the sum includes two of three sessions.

Under **Settings → Model settings**, administrators can import models from their workspace or add model IDs, change their order and save a global default. Telegram lists available ranked models first and keeps the remaining models in provider order. Unpinning a model leaves it available. The default applies to Telegram and new workbench chats when supported. Personal selections take priority. Existing web threads and SSH configuration stay unchanged.

The optional Telegram service handles private messages for existing Sessions. Link from the dashboard using a one-time command valid for ten minutes. Existing bindings retain the previous private workspace and main thread after ownership and availability checks. New selections take precedence. Open the session menu using Telegram’s menu button. Tap a workspace to switch. A checkmark identifies the active one. Confirm New chat to start a new thread on your next message. Existing slash commands still work. Switching back resumes its Telegram thread. Use the workbench to create a workspace and for interactive prompts. Unlinking on the dashboard revokes the connection.

Send text, a photo, or a document in a private chat. Add a caption with your question. Send multiple items as one Telegram album to submit one turn. The bot groups updates separated by less than 1.2 seconds within the same album. Each group accepts up to 10 files, 10 MiB per file and 40 MiB total. Attachments are saved in a unique `/workspace/telegram-<id>/` directory. JPEG, PNG and WebP are also passed as images. While the bot is working, use **停止当前回复** in Telegram's command menu or send `/cancel` to stop the current Telegram turn, including Persistent. Stopping a turn does not undo changes already made.

Open **切换模型** or **思考级别** in the Telegram session menu to see the current workspace's Codex options. The choice applies to the next message, including on a resumed thread. The bot remembers the selection for that workspace and provider across new chats. **恢复默认** uses the first available default from the global setting, workspace configuration or model catalog. Other clients' configuration files stay unchanged. Use **刷新** in the model menu to reopen the idle Codex connection and return to the first page. Connected clients, active work and pending approvals block this refresh. Turning pages reuses the connection.

**∞ 持续模式** appears only for models that advertise Persistent reasoning. It can use more tokens. Select a different level to turn it off for the next message. The bot waits up to 24 hours plus 15 minutes for an accepted Persistent turn. A bot restart or a dropped connection can still interrupt delivery.

## Model providers

Administrators can manage an individual account under **Users → Manage → API settings**. Add, edit or remove custom channels and select the default for subsequent requests. Keys are masked. Leave the field empty to keep a saved key, or enter a replacement when changing the base URL. Shared gateway credentials remain in admin settings. Users authorize 0-0 themselves.

Use **API settings** on the web or in Telegram's private session menu. Switch among configured providers with a button. New requests for all workspaces of the linked Argus account follow the selection. Configure custom keys only on the web. Existing keys and defaults stay in place until the user changes them.

**Sign in with 0-0** authorizes a dedicated, reusable model key. The gateway checks the issuer’s public OAuth metadata for the registered Argus callback before redirecting. After a successful model catalog check the gateway saves the key and selects 0-0 as the default in one transaction. Usage is billed to the authorizing 0-0 account. Disconnecting in Argus removes the saved key. Revoke it separately at [0-0 API keys](https://0-0.pro/keys).

The registered client is `argus` with the exact callback `https://argus.fugue.pro/api-keys`. Pending PKCE requests live for ten minutes on the single gateway. Restart authorization after a gateway restart. The gateway encrypts new OAuth keys with `ARGUS_STATE_ENCRYPTION_KEY` when configured, otherwise with a domain-separated key derived from `ARGUS_TOKEN`. Keep these secrets stable. Rotating the relevant secret without migrating encrypted state requires reauthorization. The installation identifier also depends on the gateway token, so rotating it may create a new connection.

Managed SSH and gateway launches check the current Session's model channel with `HEAD /openai/v1/models`. For supported 0-0 channels, Codex fetches its native catalog through that gateway using the Session token. The catalog URL changes when the channel or key changes so Codex can separate its caches. Other channels use Codex's bundled list. User-defined providers, custom catalogs and explicit discovery opt-outs are preserved.

After switching providers, restart the remote Codex process or reconnect the workbench once the Session is idle. Existing turns and approval requests stay connected. The gateway resolves inference credentials for each request.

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

To run `telegram-bot`, bind the existing `ARGUS_TOKEN` privately to the gateway and bot. Set `TELEGRAM_BOT_TOKEN` on the gateway. A readable, previously stored bot token takes precedence. Configure the bot's service bindings separately, without the model or Fugue keys. The bot uses the manifest's private gateway endpoints and receives private messages over outbound Telegram long polling. No public callback is required. On upgrade, the bot removes a webhook only when it matches its previous `FUGUE_APP_URL` plus `/telegram/webhook` or the configured `TELEGRAM_WEBHOOK_URL`. The transition preserves pending updates. Messages older than 30 minutes are ignored to avoid executing stale instructions. Keep one gateway and one bot replica. The single-use attach tickets expire after 45 seconds and stay in gateway memory. Roll out the gateway before starting the bot. When omitting Telegram, deploy only the core services.

While Codex works, the bot refreshes Telegram’s native typing indicator every four seconds. It sends each part of the answer as a new text message without buttons. Menu controls stay in their own panel. The bot checks the binding and thread before each part and before retrying a rejected or unconnected send. It does not replay a Codex turn or resend a message whose delivery is uncertain.

Run `npm ci && npm test` inside `apps/telegram-bot`. Set `ARGUS_TEST_TELEGRAM=1` for `tests/codex_smoke.py` to exercise Persistent, changing effort and restoring defaults with a simulated model and real Codex process. These checks send no messages to Telegram.

## Codex over managed SSH

For a Session with a Fugue managed SSH endpoint, use the SSH host configured by Fugue in Codex Desktop. The runtime uses `/workspace` as the login home and prepares the model provider before the first WebSocket connection. SSH and the gateway both use `/workspace/.codex` for configuration and history. The Pod only listens for the internal gateway connection on port 7777. Updating the runtime image does not enable SSH access for a Session.

## Upgrades

Keep the current database, state directory, signing keys and encryption key. Existing account, Session, workspace and model bindings are read in place. Legacy automation data stays inert. Unmapped apps are left alone. The gateway only continues explicit pending deletions with a pinned identity. Review old integrations, global environment bindings and the images of existing Pods separately. A new build source affects newly provisioned Pods.

The console moves a Session out of the active list once the gateway records the deletion and blocks new connections and model access. Unbound legacy Sessions require discovery first. The worker disconnects clients, verifies the pinned application identity and asks Fugue to delete the app directly. It never opens the workspace or copies files to the gateway. A failed request keeps the binding for explicit retry. Argus removes Session references only after confirmed application removal. Fugue manages volume retention separately. Compare the `session_delete_accept` and `session_delete` spans to distinguish acknowledgment from application removal.

At startup the new runtime preserves `/workspace/.codex` and user files. It archives an unmodified, known Argus `AGENTS.md` as `.argus-legacy-instructions-<sha256>.md` on the same volume and removes the exact legacy Argus MCP table from the Codex configuration. Modified instructions and user-defined tools remain. Existing threads retain their history. Start a new thread for fresh context.

Deploy the gateway first. Upgrade existing Session images for automatic catalog discovery. The former `ARGUS_CODEX_MODEL_CATALOG` provisioning flag is no longer needed. For a running 0.174.0 workspace awaiting its image upgrade, the new script can refresh just the managed catalog once without restarting the Pod. Run `ssh HOST 'python3 - /workspace/.codex --catalog-only' < scripts/seed_codex_config.py` from this checkout with the Session's managed SSH alias. Reopen Codex to load the result. Until the image upgrade, repeat after switching the channel or rotating its key.

## Local development and checks

Copy `.env.example` to `.env` for local use only. Run `docker compose up --build` to serve the workbench on localhost:3000 and the gateway on localhost:8080. Creating a real Pod requires a separate Fugue development project, a runtime image and private connectivity between the gateway and Pods. Compose uses its own development volume.

Use Python 3.12 or later and Node 22. Unit tests use temporary local state. The optional smoke test needs Codex CLI 0.180.0 on PATH. It starts a real gateway, TCP bridge and Codex process against local Fugue fixtures and a simulated streaming model, then checks thread recovery, model discovery, key rotation and bundled fallback.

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
