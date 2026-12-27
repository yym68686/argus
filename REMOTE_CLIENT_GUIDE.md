# Argus client guide

## Sign in

Call `GET /auth/status` to check `allowRegistration` and `requireInvite`. When registration is enabled, `POST /auth/register` accepts JSON fields `email`, `password` and, if required, `inviteCode`. For an existing account use the login endpoint.

```bash
curl -sS -X POST "$ARGUS_HTTP/auth/login" \
  -H 'Content-Type: application/json' \
  -d '{"email":"user@example.com","password":"your-password"}'
```

Use the returned `sessionToken` as `Authorization: Bearer <token>`. `GET /auth/me` returns the signed-in account. `POST /auth/logout` revokes the current console login. Never log tokens or full WebSocket URLs.

## Console integration

With a console login, use `GET /me/channels`, `GET /me/developer-keys`, `GET /me/usage` and `GET /me/telegram-link`. To link Telegram, POST to `/me/telegram-link` and show the returned private `command` and `expiresAtMs` to the signed-in user. The command is single-use. Generating another invalidates it. DELETE the same path to unlink. Keep binding codes out of logs and URLs on your own site.

To choose a ready provider, POST to `/me/channels/<channelId>/select`. For 0-0, open [API settings](https://argus.fugue.pro/api-keys) in the user's browser. The signed-in console handles consent and the single-use callback. Refresh `GET /me/channels` on return and check `currentChannelId`, `ready` and `oauthConnected`. Other clients should never collect the 0-0 key or authorization code.

Use the account's `isAdmin` flag to display administration links. Admins can list `/admin/users`, `/admin/usage`, `/admin/overview` and `/admin/sessions`. A DELETE on `/admin/sessions/<id>` must include the exact `expectedContainerId` from the list. Developer keys cannot access console administration. Treat 401 as a sign-in failure, 403 as insufficient permission and 409 as a reason to refresh state before making changes.

`sessionCount` on each admin user and in overview totals counts current sessions in the directory, including disabled sessions and failed deletions. Pending deletions appear separately. The overview also includes unowned sessions. Display `null` as unavailable when the inventory cannot be read. A zero means the inventory was read successfully.

## Open a workspace

List owned Sessions with `GET /sessions` and read the `sessions` array. A WebSocket connection to `/ws` without a Session ID creates a new persistent workspace. Reuse a saved ID to reconnect. Browser clients can supply a URL-encoded token in the query when headers are unavailable.

```text
wss://example.test/ws?token=<session-token>
wss://example.test/ws?session=<session-id>&token=<session-token>
```

Send one JSON object per text frame. Wait for the `argus/session` notification and save `params.id`. Provisioning can first emit `argus/runtime/status`. Allow up to ten minutes for a cold image transfer and initialization with the default gateway settings. Keep the original connection open during provisioning. On `argus/runtime/error`, inspect `params.errorClass` and `params.message`. Refresh the Session list before retrying a failed new connection.

## Talk to Codex

Initialize every connection. Wait for the response with ID 1 before sending `initialized`. Use distinct request IDs and match responses by ID. Events can arrive between responses.

```jsonl
{"id":1,"method":"initialize","params":{"clientInfo":{"name":"client","version":"1.0.0"}}}
{"method":"initialized"}
```

Create a Thread, wait for `result.thread.id` and use it in the user turn. Save `result.turn.id` to allow interruption.

```jsonl
{"id":2,"method":"thread/start","params":{"cwd":"/workspace","approvalPolicy":"on-request","sandbox":"workspace-write"}}
{"id":3,"method":"turn/start","params":{"threadId":"<thread-id>","input":[{"type":"text","text":"Hello"}]}}
```

Render `item/agentMessage/delta` and observe `turn/completed`. When Codex requests approval, show the requested action to the user and answer on the same connection using the original request ID. For example, a declined command execution approval with ID 7 receives `{"id":7,"result":{"decision":"decline"}}`. To stop an active turn, send the following request.

```json
{"id":4,"method":"turn/interrupt","params":{"threadId":"<thread-id>","turnId":"<turn-id>"}}
```

Closing the socket retains the workspace. After reconnecting to the same Session and initializing, list saved threads, resume the desired one and read its turns. Wait for each response. A resumed Thread can receive another native `turn/start`.

```jsonl
{"id":5,"method":"thread/list","params":{"cwd":"/workspace","limit":30}}
{"id":6,"method":"thread/resume","params":{"threadId":"<thread-id>"}}
{"id":7,"method":"thread/read","params":{"threadId":"<thread-id>","includeTurns":true}}
```

## Session management

- `GET /healthz` checks process health. `GET /readyz` checks the runtime image.
- After explicit user confirmation, send `DELETE /sessions/<id>?expectedContainerId=<containerId>` using the application identity from a fresh listing. With `Prefer: respond-async`, the gateway can accept a matching stored binding without waiting for provider discovery. A stale confirmation returns 409. Refresh before asking the user again.
- HTTP 202 means the deletion is recorded. Disconnect the Session and show background cleanup. The application and storage may still exist. `GET /sessions?deletionsOnly=true` lists only pending and failed jobs on current gateways. Merge updates by Session ID and container ID, keeping unrelated rows. A pending job reports `deleting`. Warn the user before confirmation that Argus will not save a workspace copy. Fugue manages storage retention independently. A failed job reports `delete_failed` and requires an explicit retry. The job disappears after confirmed application removal. The same rules apply to `/admin/sessions`, where the container ID is mandatory for DELETE. On an ambiguous network error, refresh the full list without replaying DELETE. A disconnect alone never requests deletion.
- HTTP 401 requires authentication. A 403 indicates a permission or registration restriction. A 404 may indicate a missing or inaccessible Session. On 409 refresh the list and confirm the identity again. On 429 respect the current rate or usage limit. On 503 check readiness and retry later.
- WebSocket 1008 indicates an access, Session or policy error. On 1012 reconnect to the same Session. On 1011 check the runtime error notification. Leave `disabled` and `deleting` entries disconnected.

The runtime uses its own scoped credentials for `POST /openai/v1/responses`, `POST /openai/v1/responses/compact` and, on supported channels, `GET /openai/v1/models?client_version=<version>`. Ordinary clients send turns over the WebSocket.
