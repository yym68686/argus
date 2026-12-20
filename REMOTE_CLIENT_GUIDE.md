# Argus 远程客户端接入/操作文档（给同伴/另一个 Agent 用）

> 重要安全提醒：你在聊天里粘贴的 `sk-...` 看起来像“真实密钥/令牌”。这类信息一旦写进文档或代码仓库（或出现在 URL query、代理日志、浏览器历史、截图里）就很容易泄露并被滥用。
>
> - 建议立刻**更换网关 Token**（用随机字符串，不要用任何 API Key）并只用私密渠道发给同伴。
> - 本文档里用 `<ARGUS_TOKEN>` 占位；把真实 token 通过私信/密码管理器/一次性消息发给同伴即可。

## 0. 普通开发者用户怎么接入（推荐）

如果你是 Argus 的**普通开发者用户**，而不是 operator/admin，请不要直接使用网关 master token（`ARGUS_TOKEN`）。

推荐流程是：

1. 在前端注册/登录，或调用：

```bash
curl -sS \
  -H 'Content-Type: application/json' \
  -X POST "http://$HOST:8080/auth/register" \
  -d '{"email":"dev@example.com","password":"strong-password","inviteCode":"<OPTIONAL_INVITE>"}'
```

或：

```bash
curl -sS \
  -H 'Content-Type: application/json' \
  -X POST "http://$HOST:8080/auth/login" \
  -d '{"email":"dev@example.com","password":"strong-password"}'
```

返回里会有：

- `sessionToken`：给 Web 控制台 / 账户管理接口使用
- `issuedDeveloperApiKey.token`：仅首次注册时返回，一次性展示，给你的应用接入使用

2. 用 `sessionToken` 或 developer API key 调用自助接口：

- `GET /me/developer-keys`
- `POST /me/developer-keys`
- `DELETE /me/developer-keys/{keyId}`
- `GET /me/agents`
- `POST /me/agents`
- `POST /me/agents/{agentId}/use`
- `PATCH /me/agents/{agentId}`
- `PUT /me/agents/{agentId}/model`
- `DELETE /me/agents/{agentId}`
- `GET /me/agents/{agentId}/connection`

3. 推荐先创建/选择一个 agent，再获取连接包：

```bash
curl -sS \
  -H "Authorization: Bearer <DEVELOPER_API_KEY>" \
  "http://$HOST:8080/me/agents/<AGENT_ID>/connection"
```

返回里会包含：

- `ws.url`：该 agent 当前 session 对应的 `/ws?session=...` 地址
- `openai.url` + `openai.token`：给 `/openai/v1/responses` 用的 session 级派生 token
- `mcp.token` / `node.token`：分别给 `/mcp` 和 `/nodes/ws` 用的 session 级派生 token（如果 operator 配置了对应 master secret）

4. 你的应用接入方式：

- 直连 `/ws`：
  - 使用 `ws.url`
  - 用 developer API key 做 `Authorization: Bearer ...`
  - 浏览器若不能加 header，可把同一个 developer API key 放在 `?token=...`
- 直连 `/openai/v1/responses`：
  - 使用 `openai.url`
  - 用 `openai.token` 做 `Authorization: Bearer ...`
  - 这里**不要**直接传 developer API key；应该使用返回的 session 级派生 token

这个模式适合“用户在 Argus 前端创建账号，拿到 key，然后把 agent 接进自己的应用”。

## 1. 你要连的服务器信息

先在本地准备环境变量（不要把 token 写进代码仓库/截图/URL）：

```bash
export HOST="<YOUR_SERVER_HOST>"
export ARGUS_TOKEN="<ARGUS_TOKEN>"
```

- 服务器 HOST（IP 或域名）：`$HOST`
- 网关 HTTP（用于健康检查 / sessions&nodes&automation 管理）：`http://$HOST:8080`
- 网关健康检查：`http://$HOST:8080/healthz`
  - 期望返回：`{"ok":true}`
- 网关 WebSocket（给程序接入 app-server runtime）：`ws://$HOST:8080/ws`
- Host Agent WebSocket（统一设备接入；推荐本机 Codex 接入方式）：`ws://$HOST:8080/host-agent/ws`
- Node Host WebSocket（可选；设备能力注册）：`ws://$HOST:8080/nodes/ws`
- 网关 MCP（可选；给 runtime 容器内 agent 调用的 MCP Server）：`http://$HOST:8080/mcp`
- 可选：Web UI（用于验证后端；需要服务器启动 web 服务）：`http://$HOST:3000`

认证方式（二选一）：

- 推荐（程序端）：HTTP Header `Authorization: Bearer <ARGUS_TOKEN>`
- 兼容（浏览器/简单客户端）：URL 参数 `?token=<ARGUS_TOKEN>`
  - 完整示例：`ws://$HOST:8080/ws?token=<ARGUS_TOKEN>`

> 备注：
>
> - 如果服务端配置了分离 token（`ARGUS_NODE_TOKEN` / `ARGUS_MCP_TOKEN`），则 Node Host / MCP 会使用对应的 master secret；未配置时默认复用 `ARGUS_TOKEN`。
> - 如果你要把一台电脑作为“一等 native Codex host”接入，不再推荐直接手工连 `/runtime-host/ws` 或 `/nodes/ws`；优先使用新的 enrollment 流程：
>   1. 管理端调用 `POST /host-agent/enroll-token`
>   2. 目标机器执行 `argus connect --gateway <base> --enroll-token <token> --default`
>   3. 机器随后通过 `/host-agent/ws` 同时提供 native runtime + control plane
> - Node Host（`/nodes/ws`）是按 **session 隔离** 的：推荐用派生 token `argus-node-v1.<sessionId>.<sig>` 把 node 绑定到指定 session（`sig = base64url(hmac_sha256(master, sessionId)).rstrip("=")[:32]`）。
>   - 如果服务端开启了认证，raw master token **不会被接受**（必须用派生 token）。
> - MCP（`/mcp`）是按 **session 隔离** 的：**必须**使用派生 token `argus-mcp-v1.<sessionId>.<sig>`（raw master token **不会被接受**）。
>   - Docker provisioning 模式下，runtime 容器会自动获得自己的派生 `ARGUS_MCP_TOKEN`（通常外部客户端不需要直接调用 `/mcp`）。

## 2. 系统架构（你在写客户端时需要知道的）

1) 客户端连接网关的 WebSocket：`/ws`  
2) 网关把每条 WebSocket 文本消息当作“一行 JSON”（JSON-RPC 风格）转发给后端  
3) 当前部署模式通常是：**一个 WebSocket 连接 = 网关创建一个 runtime 容器**  
4) 成功连上后，网关会先发一个通知给客户端（可忽略，但建议保存）：
```json
{"method":"argus/session","params":{"id":"<SESSION_ID>","mode":"docker","attached":false,"created":true}}
```
字段含义：`attached=true` 表示你通过 `?session=<SESSION_ID>` 重新挂载到已有 session；`created=true` 表示本次连接新建了 runtime 容器（否则为复用已有容器）。
5) WebSocket 断开后：容器会被保留（你可以通过 `DELETE /sessions/<SESSION_ID>` 手动删除）  
6) 对话线程（thread）会写入 runtime 的持久化 workspace（默认在 `/workspace/.codex`；网关会为每个 session 挂载独立 workspace）
   - 恢复“工作上下文”：`thread/resume`
   - 拉取“历史消息/回放记录”：`thread/read` + `includeTurns: true`（用于 UI/客户端刷新后回填聊天记录）

## 3. 最快验证：用浏览器 Web UI（可选）

> 如果服务器没有启动 Web UI（或你不想依赖 UI），可以跳过本节，直接按第 4 节实现你自己的客户端。

1) 打开：`http://$HOST:3000`
2) 页面上找到 `WebSocket URL` 输入框，填：

```
ws://$HOST:8080/ws?token=<ARGUS_TOKEN>
```

（浏览器无法设置 `Authorization` header，所以这里用 `?token=`；写 Node/Python 客户端时建议用 `Authorization: Bearer ...`。）

3) 点 `Connect`，成功后状态会显示 `connected`，并自动初始化 + 新建/恢复 thread  
4) 输入框里发消息即可（UI 支持连续发送；同一 thread 忙时会排队成 follow-up，在当前 turn 完成后自动触发下一次 turn）

如果你要“重连同一个容器”：

- 通过 `GET /sessions` 拿到 `<SESSION_ID>`
- 然后用带 `session` 的 URL 连接：
```
ws://$HOST:8080/ws?token=<ARGUS_TOKEN>&session=<SESSION_ID>
```

如果 `Connect` 一闪就断开：

- 先检查 `http://$HOST:8080/healthz` 是否正常
- 多数情况下是 token 不对（服务端会用 1008 关闭）或网络/代理阻断 WebSocket

## 4. 客户端协议要点（程序实现必读）

### 4.1 传输层格式

- 传输：WebSocket 文本帧（text frame）
- 每一帧内容：**一个 JSON 对象字符串**（无需手动加 `\n`；网关会自动补 `\n` 再转发给后端）
- 后端返回：也是一条条 JSON（网关按“行”拆开后逐条作为 WebSocket text frame 发回）

### 4.1.1 Session（容器会话）管理接口（可选）

网关托管运行时（如 Docker 或 Fugue）时，客户端可以列出和删除会话。个人接口只允许操作自己的会话，管理员可使用对应的 `/admin/sessions` 接口。

- 列出当前 sessions：
```bash
curl -sS -H "Authorization: Bearer $ARGUS_TOKEN" "http://$HOST:8080/sessions"
```

- 删除某个 session（等价删除容器）：
```bash
curl -sS -X DELETE -H "Authorization: Bearer $ARGUS_TOKEN" "http://$HOST:8080/sessions/<SESSION_ID>"
```

删除会话还会移除关联的智能体和聊天绑定。确认操作时请展示具体会话 ID 和智能体 ID。

- `200` 表示删除已完成。
- Fugue 返回 `202` 和 `{"ok":true,"sessionId":"…","status":"deleting"}` 时，网关正在后台归档工作区并等待容器移除。每隔几秒查询同一范围的会话列表。归档期间，可选字段 `archivedFileCount` 表示本次任务已归档的文件数。状态 `deleting` 表示仍在进行，`delete_failed` 表示失败，可核对后重试。成功获取的列表中不再包含该会话时，才提示删除完成。
- 对 Fugue 会话，建议在 DELETE 路径后追加 `?expectedContainerId=<CONTAINER_ID>`，使用列表中该行的 `containerId`。若容器已变化，网关返回 `409`，请刷新后重新确认。
- 请求超时或断线时，先刷新状态，避免自动重发 DELETE。

### 4.2 初始化握手（必须）

连接 WebSocket 后，必须先做一次初始化，否则所有请求会报 `Not initialized`：

1) `initialize`（request，有 `id`）
```json
{"jsonrpc":"2.0","method":"initialize","id":0,"params":{"clientInfo":{"name":"my_client","title":"My Client","version":"0.0.1"}}}
```

2) 等待响应（response，有同一个 `id`）
```json
{"id":0,"result":{...}}
```

3) `initialized`（notification，无 `id`）
```json
{"jsonrpc":"2.0","method":"initialized","params":{}}
```

### 4.3 Thread（对话会话）与 Turn（一次提问）

你有两种方式：

- 新开对话：`thread/start`
- 恢复“工作上下文”：`thread/resume`（需要你保存之前拿到的 `thread.id`）
- 拉取“历史消息/回放记录”：`thread/read`（推荐 `includeTurns: true`，把 `thread.turns[].items[]` 里的 `userMessage/agentMessage` 渲染成聊天）

#### 新开 thread
```json
{"jsonrpc":"2.0","method":"thread/start","id":1,"params":{"cwd":"/workspace","approvalPolicy":"never","sandbox":"workspace-write"}}
```

响应示例（拿到 `thread.id`，务必保存）：
```json
{"id":1,"result":{"thread":{"id":"thr_123", "...":"..."}}}
```

#### 恢复 thread（断线重连继续进度）
```json
{"jsonrpc":"2.0","method":"thread/resume","id":2,"params":{"threadId":"thr_123"}}
```

#### 读取 thread（不恢复也可，用于回填历史消息）
```json
{"jsonrpc":"2.0","method":"thread/read","id":4,"params":{"threadId":"thr_123","includeTurns":true}}
```

#### 发起一次对话 turn（发 prompt）
```json
{"jsonrpc":"2.0","method":"turn/start","id":3,"params":{"threadId":"thr_123","input":[{"type":"text","text":"say test"}],"cwd":"/workspace","approvalPolicy":"never","sandboxPolicy":{"type":"externalSandbox","networkAccess":"enabled"}}}
```

之后你会收到大量 `notification`（`method` 字段存在、没有 `id`），典型包括：

- `item/agentMessage/delta`：流式输出的增量文本（你需要拼接显示）
- `item/completed`：某个 item 完成
- `turn/completed`：本次 turn 完成（UI/客户端应在这里“解锁下一次发送”；如果是取消，`turn.status` 会是 `interrupted`）

特殊静默标记：

- 普通用户 turn 中，如果 agent 最终只输出 `NO_TEXT`，表示“本轮故意不产生用户可见文本”。网关会尽量过滤对应的 agentMessage 流和 Telegram 投递；客户端即使在历史 `thread/read` 中看到整条 agent message 为 `NO_TEXT`，也应把它当作空回复跳过。
- heartbeat turn 的静默 ACK 仍然是 `HEARTBEAT_OK`；不要在普通用户 turn 中复用它。

#### 推荐：用网关的 `argus/input/enqueue`（支持 followup queue + 自动合并 systemEvent）

如果你的 UI/客户端希望支持“同一 thread 忙时不打断、而是排队为下一次 turn（follow-up）”，建议不要直接调用 `turn/start`，而是调用网关内置 helper：

```json
{"jsonrpc":"2.0","method":"argus/input/enqueue","id":3,"params":{"threadId":"thr_123","text":"say test"}}
```

响应示例（立即开始 turn）：

```json
{"id":3,"result":{"ok":true,"threadId":"thr_123","queued":false,"started":true,"turnId":"turn_abc"}}
```

响应示例（thread 忙 → 排队为 follow-up）：

```json
{"id":3,"result":{"ok":true,"threadId":"thr_123","queued":true,"started":false,"followupDepth":2}}
```

之后仍然是等 `turn/completed`（notification）来判断“这一轮结束”，并渲染最后的 agent message。

#### 打断当前用户 turn：`argus/turn/cancel`

如果你的客户端需要“立刻打断当前用户正在执行的 turn”，可以调用网关 helper：

```json
{"jsonrpc":"2.0","method":"argus/turn/cancel","id":4,"params":{"threadId":"thr_123"}}
```

私聊 / main thread 也可以直接写：

```json
{"jsonrpc":"2.0","method":"argus/turn/cancel","id":4,"params":{"target":"main"}}
```

响应示例（已接受取消请求）：

```json
{"id":4,"result":{"ok":true,"cancelRequested":true,"threadId":"thr_123","turnId":"turn_abc"}}
```

响应示例（当前没有可打断的用户 turn）：

```json
{"id":4,"result":{"ok":true,"cancelRequested":false,"reason":"NO_ACTIVE_USER_TURN","threadId":"thr_123"}}
```

注意：

- 这个 helper **只会取消用户发起的 turn**
- heartbeat / cron / 其他 system turn **不会**被这个 helper 打断
- helper 返回 `cancelRequested=true` 只表示“已提交取消请求”；真正结束仍然以 `turn/completed` 通知为准
- 被取消的 turn 会在 `turn/completed` 里带 `turn.status = "interrupted"`

### 4.4 Approvals（可能会出现的审批请求）

当模型要执行命令/改文件，服务端可能发来一个**带 `id` 的 request**，例如：

```json
{"id":100,"method":"item/commandExecution/requestApproval","params":{...}}
```

客户端必须回一个 response：

```json
{"id":100,"result":{"decision":"decline"}}
```

> 你的客户端可以先简单实现“永远拒绝”（最安全），或根据产品需求弹窗让用户选 accept/decline。

## 5. 参考实现（最小可跑样例）

### 5.1 Node.js（推荐做 MVP）

依赖：
```bash
npm i ws
```

示例 `client.mjs`（把 token 通过环境变量注入，不要写死）：
```js
import WebSocket from "ws";

const token = process.env.ARGUS_TOKEN;
if (!token) throw new Error("Missing ARGUS_TOKEN");

const host = process.env.HOST;
if (!host) throw new Error("Missing HOST");

const sessionId = process.env.ARGUS_SESSION_ID; // optional: reattach to an existing session
const url = new URL(`ws://${host}:8080/ws`);
if (sessionId) url.searchParams.set("session", sessionId);

const ws = new WebSocket(url.toString(), {
  headers: { Authorization: `Bearer ${token}` },
});

let nextId = 1;
const pending = new Map();

function send(obj) {
  ws.send(JSON.stringify(obj));
}

function rpc(method, params) {
  const id = nextId++;
  send({ jsonrpc: "2.0", method, id, params });
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

ws.on("open", async () => {
  await rpc("initialize", { clientInfo: { name: "node_client", title: "Node Client", version: "0.0.1" } });
  send({ jsonrpc: "2.0", method: "initialized", params: {} });

  const t = await rpc("thread/start", { cwd: "/workspace", approvalPolicy: "never", sandbox: "workspace-write" });
  const threadId = t.thread.id;
  console.log("threadId =", threadId);

  await rpc("turn/start", {
    threadId,
    input: [{ type: "text", text: "say test" }],
    cwd: "/workspace",
    approvalPolicy: "never",
    sandboxPolicy: { type: "externalSandbox", networkAccess: "enabled" },
  });
});

ws.on("message", (data) => {
  const msg = JSON.parse(String(data));

  // server->client request (approval etc.)
  if (msg.id !== undefined && msg.method) {
    // safest default: decline everything
    send({ id: msg.id, result: { decision: "decline" } });
    return;
  }

  // response
  if (msg.id !== undefined) {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message || "RPC error"));
    else p.resolve(msg.result);
    return;
  }

  // notifications (streaming)
  if (msg.method === "argus/session") {
    console.log("sessionId =", msg.params?.id, "created =", msg.params?.created, "attached =", msg.params?.attached);
  }
  if (msg.method === "item/agentMessage/delta") {
    process.stdout.write(msg.params?.delta ?? "");
  }
  if (msg.method === "turn/completed") {
    process.stdout.write("\n[turn completed]\n");
  }
});

ws.on("close", (code, reason) => console.log("closed:", code, reason.toString()));
ws.on("error", (e) => console.error("ws error:", e));
```

运行：
```bash
HOST="<YOUR_SERVER_HOST>" ARGUS_TOKEN="<ARGUS_TOKEN>" node client.mjs
# 可选：重连同一个容器
# HOST="<YOUR_SERVER_HOST>" ARGUS_TOKEN="<ARGUS_TOKEN>" ARGUS_SESSION_ID="<SESSION_ID>" node client.mjs
```

### 5.2 Python（可选）

依赖：
```bash
python3 -m pip install websockets
```

实现思路同上：维护自增 `id` + pending map；按上面“初始化/线程/turn”流程发消息；拼 `item/agentMessage/delta`。

## 6. 断线重连“继续上次进度”的实现建议

客户端要做两件事：

1) **保存 sessionId**：从 `argus/session` 通知里拿到 `params.id` 后保存；重连时用 `ws://.../ws?session=<SESSION_ID>`（并保持同样的认证方式：header 或 `?token=`）挂载回同一个容器（避免每次断线都创建新容器）
2) **保存 threadId**：第一次 `thread/start` 的 response 里拿到 `result.thread.id` 后保存（浏览器可以用 localStorage；桌面/移动端用本地存储）
3) 重连后走：`initialize` → `initialized` → `thread/resume(threadId)` → 继续 `turn/start`（或用 `argus/input/enqueue`）

> 注意：恢复的是“对话/上下文 + workspace 文件”，不是“容器里跑着的进程”。容器销毁后，后台进程/内存态都会消失。

## 7. 常见错误速查

- 托管 runtime 的启动与 Codex 初始化是两个阶段。网关接受连接后可先发送 `argus/runtime/status`（`params.phase="provisioning"`）；收到 `argus/session` 表示 runtime 已连接，此时才开始计算上游 `initialize` 的超时。容器启动也必须有独立的有界超时，Telegram bot 默认最多等待 240 秒。
- `argus/runtime/error` 表示容器启动失败：`params.errorClass` 是稳定分类，`params.message` 是可直接展示的说明。客户端应以该原因结束待处理请求；随后网关会关闭连接。`runtime_storage_capacity_unavailable` 表示调度器确认持久化存储不足，与模型或 API Key 无关。不要把它替换成笼统的初始化超时。
- `runtime_storage_full` 表示 runtime 初始化前输出了明确的磁盘写满诊断，随后连接退出。客户端应展示“运行环境存储空间已满，请扩容或清理后重试”，不要用通用 `1011` 覆盖它。这不代表网关会自动扩容、删除文件或重建工作区；其他断线也不能据此推断为磁盘满。
- Telegram 附件的获取信息、下载、保存错误会分别报告。只对只读获取/下载的瞬时网络错误及临时服务错误最多尝试三次；不重试模型提交、消息发送或远程文件写入。附件有任何失败时整条消息（包括文字）不提交给模型，用户应按提示重发完整消息；不静默忽略失败附件。
- `GET /healthz` 404：你连到的不是 FastAPI 网关（端口被别的服务占了或反代配置错误）
- WebSocket `1006`：网络中断/代理拦截/服务端异常中止（看网关 logs 最快）
- WebSocket `1008`：Unauthorized（token 不对/没带 token）
- 页面 Connect 后立刻断开：十有八九是 token 或网络问题；先跑通 `/healthz`
