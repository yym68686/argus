import { test } from "node:test";
import { strict as assert } from "node:assert";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { chat, handler, listener, splitText } from "./index.mjs";

const privateUpdate = { update_id: 55, message: { from: { id: 1 }, chat: { id: 1, type: "private" }, text: "Hi" } };

test("webhook authenticates requests, ignores public chats and mismatched senders", async (t) => {
  const calls = [];
  const handle = handler({
    gateway: async (data) => {
      calls.push(data);
      return { sessions: [] };
    },
    send: async () => {},
  });
  const server = listener("fixture", handle, () => true);
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port + "/telegram/webhook";
  const post = (secret, data) =>
    fetch(url, { method: "POST", headers: { "x-telegram-bot-api-secret-token": secret }, body: JSON.stringify(data) });
  assert.equal((await post("invalid", privateUpdate)).status, 403);
  for (const chat of [
    { id: 1, type: "group" },
    { id: 2, type: "private" },
  ])
    assert.equal(
      (await post("fixture", { ...privateUpdate, message: { ...privateUpdate.message, chat } })).status,
      200,
    );
  assert.equal(calls.length, 0);
  assert.equal((await post("fixture", privateUpdate)).status, 200);
  assert.deepEqual(calls, [{ telegramUserId: 1, updateId: 55, action: "chat" }]);
});

test("basic commands never invoke a model and do not cross workspaces", async () => {
  const calls = [],
    sent = [];
  const handle = handler({
    gateway: async (data) => {
      calls.push(data);
      return { sessionId: "123456abcdef", sessions: [{ name: "Workspace", id: "123456abcdef" }] };
    },
    send: async (id, text) => sent.push(text),
    turn: async () => assert.fail("unexpected inference"),
  });
  for (const text of ["/start single_use", "/sessions", "/use_123456abcdef", "/use 123456abcdef", "/new", "/help"])
    await handle({ ...privateUpdate, message: { ...privateUpdate.message, text } });
  assert.deepEqual(
    calls.map((r) => r.action),
    ["link", "list", "select", "select", "new"],
  );
  assert.equal(calls[2].sessionId, calls[3].sessionId);
  assert.match(sent[1], /\/use_123456abcdef/);
  const long = "⭐️😀".repeat(3500);
  const parts = splitText(long);
  assert.equal(parts.join(""), long);
  assert.ok(parts.every((s) => s.length <= 4000 && s.isWellFormed()));
});

for (const resume of [false, true])
  test("Codex " + (resume ? "resume" : "start") + " filters unrelated turns and commentary", async (t) => {
    const srv = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(srv, "listening");
    t.after(() => srv.close());
    const calls = [];
    srv.on("connection", (ws, req) => {
      assert.equal(req.headers.authorization, "Bearer single");
      const emit = (msg) => ws.send(JSON.stringify(msg));
      emit({ method: "argus/session", params: { attached: true, id: "abc" } });
      ws.on("message", (data) => {
        const { id, method, params } = JSON.parse(data);
        calls.push(method);
        if (method === "initialized") return;
        if (method === "turn/start") {
          assert.equal(params.input[0].text, "unchanged");
          for (const [threadId, turnId, text, phase] of [
            ["same", "other", "other turn"],
            ["other", "turn", "other thread"],
            ["same", "turn", "comment", "commentary"],
            ["same", "turn", "final", "final_answer"],
          ]) {
            emit({
              method: "item/completed",
              params: { threadId, turnId, item: { type: "agentMessage", text, phase, id: text } },
            });
          }
          emit({ id, result: { turn: { id: "turn" } } });
          emit({ method: "turn/completed", params: { threadId: "same", turn: { id: "turn", status: "completed" } } });
        } else emit({ id, result: { thread: { id: "same" } } });
      });
    });
    const result = await chat(
      "ws://127.0.0.1:" + srv.address().port + "/ws",
      { ticket: "single", sessionId: "abc", threadId: resume ? "same" : null },
      "unchanged",
      async (id) => {
        assert.equal(id, "same");
        assert.ok(!resume);
      },
    );
    assert.equal(result, "final");
    assert.deepEqual(calls, ["initialize", "initialized", resume ? "thread/resume" : "thread/start", "turn/start"]);
  });

test("chat replies require the current binding, repeated updates stay silent", async () => {
  const calls = [],
    sent = [];
  let verified = false;
  const handle = handler({
    gateway: async (data) => {
      calls.push(data.action);
      if (data.action === "chat") return { ticket: "fixture", sessionId: "abc" };
      if (data.action === "verify") {
        assert.equal(data.threadId, "first");
        return { ok: verified };
      }
      if (data.action === "list") return { duplicate: true };
      return { ok: true };
    },
    send: async (id, text) => sent.push(text),
    turn: async (url, b, text, remember) => {
      await remember("first");
      return "message";
    },
  });
  await handle(privateUpdate);
  assert.deepEqual(calls, ["chat", "remember", "verify"]);
  assert.deepEqual(sent, []);
  verified = true;
  await handle({ ...privateUpdate, update_id: 56 });
  await handle({ ...privateUpdate, message: { ...privateUpdate.message, text: "/sessions" } });
  assert.deepEqual(sent, ["message"]);
});
