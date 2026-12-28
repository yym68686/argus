import { test } from "node:test";
import { strict as assert } from "node:assert";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { chat, handler, pollOnce, receivePrivately, splitText, telegramUI, installMenu } from "./index.mjs";

const privateUpdate = { update_id: 55, message: { from: { id: 1 }, chat: { id: 1, type: "private" }, text: "Hi" } };

test("release only the bot's own old webhook, preserving pending messages", async () => {
  const env = { FUGUE_APP_URL: "https://bot.example.test" };
  let url = "https://other.example.test/telegram/webhook";
  const calls = [];
  async function api(method, data) {
    if (method === "getWebhookInfo") return { url };
    calls.push([method, data]);
    url = "";
  }
  await assert.rejects(receivePrivately(api, env), /unexpected webhook/);
  assert.equal(calls.length, 0);
  url = env.FUGUE_APP_URL + "/telegram/webhook";
  await receivePrivately(api, env);
  await receivePrivately(api, env);
  assert.deepEqual(calls, [["deleteWebhook", { drop_pending_updates: false }]]);
});

test("long polling advances offsets without executing old, repeated or non-private messages", async () => {
  const calls = [];
  const handle = handler({
    gateway: async (data) => {
      calls.push(data);
      return { sessions: [] };
    },
    send: async () => {},
  });
  const batch = await pollOnce(
    async (method, data) => {
      assert.equal(method, "getUpdates");
      assert.deepEqual(data, { offset: 51, timeout: 25, allowed_updates: ["message", "callback_query"] });
      return [
        [50, {}],
        [51, { date: 1 }],
        [52, { chat: { id: 1, type: "group" } }],
        [53, { chat: { id: 2, type: "private" } }],
        [55, {}],
        [55, {}],
      ].map(([update_id, extra]) => ({ update_id, message: { ...privateUpdate.message, ...extra } }));
    },
    handle,
    51,
    25,
  );
  assert.equal(batch.offset, 56);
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
  assert.match(sent[1], /Workspace/);
  assert.doesNotMatch(sent[1], /\/use/);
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
        if (method === "thread/resume") assert.equal(params.excludeTurns, true);
        if (method === "turn/start") {
          assert.equal(params.model, "gpt-6.3-astra");
          assert.equal(params.effort, resume ? "persistent" : "high");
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
      { ticket: "single", sessionId: "abc", threadId: resume ? "same" : null,
        model: "gpt-6.3-astra", effort: resume ? "persistent" : "high" },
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

test("legacy /menu uses the current selection, binding guidance requires an unlinked account", async () => {
  const sent = [];
  let linked = true;
  const handle = handler({
    gateway: async ({ action }) => {
      assert.equal(action, "list");
      if (!linked) throw Object.assign(new Error("not linked"), { status: 403 });
      return {
        sessions: [
          { id: "abc", name: "main" },
          { id: "def", name: "other" },
        ],
        sessionId: "abc",
      };
    },
    send: async (id, text) => sent.push(text),
  });
  const msg = (text) => handle({ ...privateUpdate, message: { ...privateUpdate.message, text } });
  await msg("/menu");
  await msg("/menu@arguschat_bot");
  await msg("/start");
  await msg("/start menu");
  await msg("/help");
  await msg("/unknown");
  assert.equal(sent[0], sent[1]);
  assert.equal(sent[0], sent[2]);
  assert.equal(sent[0], sent[3]);
  assert.match(sent[0], /main/);
  assert.doesNotMatch(sent.join(""), /绑定/);
  linked = false;
  await msg("/menu");
  assert.match(sent.at(-1), /尚未绑定/);
});

function tap(data, updateId = 91, overrides = {}) {
  return {
    update_id: updateId,
    callback_query: {
      id: "cb-" + updateId,
      from: { id: 1 },
      data,
      message: { from: { id: 72, is_bot: true }, message_id: 9, date: 1, chat: { type: "private", id: 1 } },
      ...overrides,
    },
  };
}

test("Telegram menu scopes and inline controls offer one command-free workflow", async () => {
  const calls = [];
  const api = async (method, args) => {
    calls.push({ method, args });
  };
  await installMenu(api);
  assert.equal(calls.filter((c) => c.method === "setMyCommands").length, 4);
  for (const entry of calls.slice(0, 4))
    assert.deepEqual(
      entry.args.commands.map((c) => c.command),
      ["menu", "cancel"],
    );
  assert.equal(calls.at(-1).method, "setChatMenuButton");
  const sessions = [
    { id: "123456abcdef", name: "main" },
    { id: "112233445566", name: "group" },
  ];
  let current = sessions[0].id;
  const actions = [];
  const handle = handler({
    botId: 72,
    ...telegramUI(api),
    turn: async () => assert.fail("Unexpected inference"),
    gateway: async (data) => {
      actions.push(data);
      if (data.action === "select") current = data.sessionId;
      return { sessions, sessionId: current, menuVersion: data.updateId };
    },
  });
  const panel = () => calls.at(-1).args;
  const buttons = () => panel().reply_markup.inline_keyboard.flat();
  const named = (label) => buttons().find((b) => b.text.includes(label)).callback_data;
  await handle(tap("open", 90));
  assert.equal(calls.at(-1).method, "sendMessage");
  assert.doesNotMatch(panel().text, /\/use|123456abcdef/);
  assert.equal(named("✓"), "use:" + current);
  await handle(tap(named("group"), 91));
  assert.equal(calls.at(-1).method, "editMessageText");
  assert.equal(panel().message_id, 9);
  assert.equal(current, sessions[1].id);
  assert.match(panel().text, /group/);
  await handle(tap(named("新对话"), 92));
  assert.match(panel().text, /group/);
  assert.ok(!actions.some((r) => r.action === "new"));
  await handle(tap(named("取消"), 93));
  assert.ok(!actions.some((r) => r.action === "new"));
  await handle(tap(named("新对话"), 94));
  await handle(tap(named("确认"), 95));
  assert.deepEqual(actions.at(-1), {
    action: "new",
    updateId: 95,
    telegramUserId: 1,
    expectedSessionId: current,
    expectedUpdateId: 94,
  });
  await handle(tap(named("使用说明"), 96));
  assert.match(panel().text, /\/cancel/);
  await handle(tap(named("返回"), 97));
  await handle(tap(named("刷新"), 98));
  assert.equal(calls.filter((c) => c.method === "answerCallbackQuery").length, 9);
  assert.equal(calls.filter((c) => c.method === "sendMessage").length, 1);
});

test("private buttons page through live models, select Persistent, and restore workspace defaults", async () => {
  const sid = "123456abcdef";
  const models = Array.from({ length: 9 }, (_, i) => ({
    id: i === 8 ? "vendor/gpt-6.3-astra" : "model-" + i,
    choice: String(i).repeat(32),
  }));
  const levels = ["high", "ultra", "persistent"].map((id, i) => ({ id, choice: "abc"[i].repeat(32) }));
  const defaultChoice = "d".repeat(32);
  let refreshes = 0;
  let model = models[0].id, effort = "high", panel;
  const handle = handler({
    botId: 72,
    ...telegramUI(async (method, params) => {
      if (method === "editMessageText") panel = params;
      else assert.equal(method, "answerCallbackQuery");
    }),
    gateway: async (data) => {
      if (data.action === "list") return { sessions: [{ id: sid, name: "main" }], sessionId: sid, model, effort };
      assert.equal(data.sessionId, sid);
      if (data.action === "select_model") {
        if (data.choice === models[8].choice) model = models[8].id;
        else if (data.choice === levels[2].choice) effort = "persistent";
        else if (data.choice === defaultChoice) { model = models[0].id; effort = "high"; }
        else assert.fail("Unexpected model selection");
      } else {
        assert.equal(data.action, "models");
        if (data.refresh) refreshes++;
      }
      return { sessionId: sid, models, efforts: model === models[0].id ? levels.slice(0, 1) : levels,
        model, effort, defaultChoice };
    },
  });
  const buttons = () => panel.reply_markup.inline_keyboard.flat();
  let n = 100;
  async function click(label) {
    const selected = buttons().find((b) => b.text.includes(label));
    assert.ok(selected, label);
    await handle(tap(selected.callback_data, ++n));
    assert.ok(buttons().every((b) => Buffer.byteLength(b.callback_data) <= 64));
  }
  await handle(tap("page:0", n));
  await click("思考级别");
  assert.ok(!buttons().some((b) => b.text.includes("持续模式")));
  await click("切换模型");
  await click("下一页");
  assert.match(panel.text, /第 2\/2 页 · 共 9 个/);
  assert.equal(refreshes, 0);
  await click("刷新");
  assert.equal(refreshes, 1);
  assert.match(panel.text, /第 1\/2 页/);
  await click("下一页");
  await click("gpt-6.3-astra");
  assert.match(panel.text, /消耗更多/);
  await click("持续模式");
  assert.ok(buttons().some((b) => b.text.includes("✓") && b.text.includes("持续模式")));
  await click("返回会话菜单");
  assert.match(panel.text, /gpt-6.3-astra.*持续模式/);
  await click("思考级别");
  await click("恢复默认");
  assert.match(panel.text, /model-0.*高/);
});

test("Persistent keeps listening past the normal turn timeout and stops on completion", async (t) => {
  // Keep the real socket's timers independent from the simulated turn deadline.
  const realTimeout = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const deadlines = new Map();
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms < 60_000) return realTimeout(fn, ms, ...args);
    deadlines.set(fn, ms);
    return fn;
  });
  t.mock.method(globalThis, "clearTimeout", (id) => {
    if (!deadlines.delete(id)) realClear(id);
  });
  const srv = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(srv, "listening");
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  srv.on("connection", (ws) => {
    const emit = (msg) => ws.send(JSON.stringify(msg));
    emit({ method: "argus/session", params: { attached: true, id: "abc" } });
    ws.on("message", (data) => {
      const { id, method } = JSON.parse(data);
      if (method === "initialized") return;
      if (method !== "turn/start") return emit({ id, result: { thread: { id: "same" } } });
      emit({ id, result: { turn: { id: "turn" } } });
      // A ping/pong barrier guarantees the turn acknowledgement was processed.
      ws.once("pong", () => {
        assert.deepEqual([...deadlines.values()], [(24 * 60 + 15) * 60 * 1000]);
        emit({ method: "turn/completed", params: { threadId: "same", turn: {
          id: "turn", status: "completed", items: [{ type: "agentMessage", id: "item", text: "done" }],
        } } });
      });
      ws.ping();
    });
  });
  const result = await chat("ws://127.0.0.1:" + srv.address().port + "/ws",
    { ticket: "one", sessionId: "abc", threadId: "same", model: "gpt-6.3-astra", effort: "persistent" }, "do it");
  assert.equal(result, "done");
  assert.equal(deadlines.size, 0);
});

test("long answers have no buttons on any part and old shortcuts still open a separate menu", async () => {
  const sent = [];
  const sessions = Array.from({ length: 19 }, (_, i) => ({ id: String(i + 1).padStart(12, "0"), name: "s" + i }));
  const api = async (method, data) => {
    if (method !== "answerCallbackQuery") sent.push({ method, data });
    if (method === "sendMessage") return { message_id: sent.length };
  };
  const handle = handler({
    botId: 72,
    ...telegramUI(api),
    turn: async () => "x".repeat(4300),
    gateway: async ({ action }) => {
      if (action === "chat") return { ticket: "test", sessionId: sessions[0].id, threadId: "thread" };
      if (action === "verify") return { ok: true };
      return { sessions, sessionId: sessions[0].id };
    },
  });
  await handle(privateUpdate);
  assert.deepEqual(sent.map((r) => r.method), ["sendChatAction", "sendMessage", "sendMessage"]);
  assert.equal(sent[1].data.text + sent[2].data.text, "x".repeat(4300));
  for (const { data } of sent.slice(1)) assert.ok(!("reply_markup" in data));
  const keyboard = () => sent.at(-1).data.reply_markup.inline_keyboard.flat();
  await handle(tap("open"));
  assert.equal(sent.at(-1).method, "sendMessage");
  assert.equal(keyboard().filter((b) => b.callback_data.startsWith("use:")).length, 8);
  await handle(tap(keyboard().find((b) => b.text.includes("下一页")).callback_data, 92));
  assert.equal(sent.at(-1).method, "editMessageText");
  assert.equal(keyboard()[0].text, "s8");
  assert.ok(keyboard().every((b) => Buffer.byteLength(b.callback_data) <= 64));
});

test("reject group and foreign callbacks, stale action and unlinked clicks never run turns", async () => {
  const calls = [],
    result = [];
  const api = async (method, args) => result.push({ method, args });
  const handle = handler({
    botId: 72,
    ...telegramUI(api),
    publicBase: "https://example.test/",
    turn: async () => assert.fail("not a chat"),
    gateway: async (r) => {
      calls.push(r);
      throw Object.assign(new Error(), { status: r.action === "new" ? 409 : 403 });
    },
  });
  await handle(tap("use:123456abcdef", 1, { from: { id: 3 } }));
  await handle(
    tap("use:123456abcdef", 2, { message: { from: { id: 72 }, chat: { id: 1, type: "group" }, message_id: 9 } }),
  );
  await handle(
    tap("new:123456abcdef:12", 3, { message: { from: { id: 73 }, chat: { id: 1, type: "private" }, message_id: 9 } }),
  );
  assert.deepEqual(calls, []);
  assert.ok(result.every((r) => r.method === "answerCallbackQuery"));
  await handle(tap("new:123456abcdef:12", 4));
  assert.match(result.at(-1).args.text, /过期/);
  await handle(tap("legacy", 5));
  assert.equal(calls.at(-1).action, "list");
  assert.equal(result.at(-1).method, "sendMessage");
  assert.equal(result.at(-1).args.reply_markup.inline_keyboard[0][0].url, "https://example.test/dashboard");
});

test("refreshing an unchanged menu does not resend it; uneditable panels get a fresh copy", async () => {
  const calls = [];
  let unchanged = true;
  const ui = telegramUI(async (method) => {
    calls.push(method);
    if (method === "editMessageText") throw Object.assign(new Error(), { status: 400, unchanged });
  });
  await ui.edit(1, 9, "menu", {});
  unchanged = false;
  await ui.edit(1, 9, "menu", {});
  assert.deepEqual(calls, ["editMessageText", "editMessageText", "sendMessage"]);
});

test("API menu opens account-scoped web authorization and switches providers without chat or credentials", async () => {
  const calls = [],
    actions = [];
  const providers = [
    { id: "0-0.pro", choice: "a".repeat(32), name: "0-0", ready: false },
    { id: "gateway", choice: "b".repeat(32), name: "gateway", ready: true, selected: true },
    { id: "ch-42", choice: "c".repeat(32), name: "My provider", ready: true, apiKey: "secret-fixture" },
  ];
  const handle = handler({
    botId: 72,
    publicBase: "https://argus.fugue.pro",
    ...telegramUI(async (method, data) => calls.push({ method, data })),
    gateway: async (req) => {
      actions.push(req);
      return { account: "123", providers, sessions: [] };
    },
    turn: async () => assert.fail("unexpected inference"),
  });
  const buttons = () => calls.at(-1).data.reply_markup.inline_keyboard.flat();
  await handle(tap("open", 1));
  await handle(tap(buttons().find((b) => b.text === "API 设置").callback_data, 2));
  assert.equal(actions.at(-1).action, "providers");
  assert.equal(buttons()[0].url, "https://argus.fugue.pro/api-keys#telegramAccount=123");
  assert.match(buttons()[0].text, /登录 0-0/);
  await handle(tap(buttons().find((b) => b.text.endsWith("My provider")).callback_data, 3));
  assert.deepEqual(actions.at(-1), {
    action: "select_provider",
    telegramUserId: 1,
    updateId: 3,
    choice: "c".repeat(32),
  });
  providers[0].ready = true;
  await handle(tap(buttons().find((b) => b.text === "刷新").callback_data, 4));
  assert.equal(buttons()[0].callback_data, "provider:" + "a".repeat(32));
  assert.doesNotMatch(JSON.stringify(calls), /secret-fixture/);
});

test("say test shows typing until Codex finishes, then sends one plain message", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const calls = [];
  const handle = handler({
    ...telegramUI(async (method, data) => calls.push({ method, data })),
    gateway: async ({ action }) => action === "chat"
      ? { ticket: "once", sessionId: "abc", threadId: "thread" }
      : { ok: true },
    turn: async (_, session, text) => {
      assert.equal(text, "say test");
      assert.equal(session.threadId, "thread");
      assert.deepEqual(calls, [{ method: "sendChatAction", data: { chat_id: 1, action: "typing" } }]);
      await Promise.resolve();
      t.mock.timers.tick(4000);
      return "test";
    },
  });
  await handle({ ...privateUpdate, message: { ...privateUpdate.message, text: "say test" } });
  t.mock.timers.tick(12000);
  assert.deepEqual(calls.map((r) => r.method), ["sendChatAction", "sendChatAction", "sendMessage"]);
  assert.deepEqual(calls[0], calls[1]);
  assert.deepEqual(calls[2].data, { chat_id: 1, text: "test", link_preview_options: { is_disabled: true } });
});

test("a binding change during Telegram backoff prevents any further answer delivery", async () => {
  const sent = [];
  let authorized = true;
  const handle = handler({
    ...telegramUI(async (method, data) => {
      if (method === "sendChatAction") return;
      sent.push(data);
      if (data.text === "private answer") throw Object.assign(new Error(), { telegram: true, status: 429 });
    }, async () => { authorized = false; }),
    gateway: async ({ action }) => action === "chat"
      ? { ticket: "once", sessionId: "abc", threadId: "thread" }
      : { ok: authorized },
    turn: async () => "private answer",
  });
  await handle(privateUpdate);
  assert.equal(authorized, false);
  assert.equal(sent.filter((s) => s.text === "private answer").length, 1);
  assert.match(sent.at(-1).text, /绑定或会话已改变/);
  assert.ok(sent.every((body) => !("reply_markup" in body)));
});

test("a stalled typing request is cancelled before delivery and never blocks the answer", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const calls = [];
  let signal;
  const handle = handler({
    ...telegramUI(async (method, data, actionSignal) => {
      calls.push(method);
      if (method === "sendChatAction") {
        signal = actionSignal;
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      }
      assert.equal(signal.aborted, true);
      assert.equal(data.text, "test");
    }),
    gateway: async ({ action }) => action === "chat"
      ? { ticket: "once", sessionId: "abc", threadId: "thread" }
      : { ok: true },
    turn: async () => {
      t.mock.timers.tick(9000);
      return "test";
    },
  });
  await handle(privateUpdate);
  assert.deepEqual(calls, ["sendChatAction", "sendMessage"]);
  assert.ok(signal.aborted);
});

test("typing failure never hides the answer and a rate limited send only retries delivery", async () => {
  const methods = [], actions = [];
  let turns = 0;
  const handle = handler({
    ...telegramUI(async (method, data) => {
      methods.push(method);
      if (method === "sendChatAction") throw new Error("offline");
      if (methods.length === 2) throw Object.assign(new Error(), { telegram: true, status: 429 });
      assert.equal(data.text, "test");
      assert.ok(!("reply_markup" in data));
    }, async () => {}),
    gateway: async ({ action }) => {
      actions.push(action);
      return action === "chat" ? { ticket: "once", sessionId: "abc", threadId: "thread" } : { ok: true };
    },
    turn: async () => { turns++; return "test"; },
  });
  await handle(privateUpdate);
  assert.equal(turns, 1);
  assert.deepEqual(actions, ["chat", "verify", "verify"]);
  assert.deepEqual(methods, ["sendChatAction", "sendMessage", "sendMessage"]);
});

test("delivery respects Telegram rate limits, caps attempts and never replays ambiguous sends", async () => {
  for (const [editing, error, expected] of [
    [true, { status: 429, retryAfter: 3 }, [3000, 3000, 4500]],
    [true, { status: 503 }, [500, 1500, 4500]],
    [true, { status: 403 }, []],
    [true, { status: 429, retryAfter: 120 }, []],
    [false, { code: "ECONNREFUSED" }, [500, 1500, 4500]],
    [false, { code: "ECONNRESET" }, []],
    [false, { status: 502 }, []],
  ]) {
    const waits = [];
    let attempts = 0;
    const ui = telegramUI(async () => {
      attempts++;
      throw Object.assign(new Error("fixture"), { telegram: true, ...error });
    }, async (ms) => waits.push(ms));
    await assert.rejects(editing ? ui.edit(1, 2, "hello") : ui.send(1, "hello"), /fixture/);
    assert.deepEqual(waits, expected);
    assert.equal(attempts, expected.length + 1);
  }
});

test("failed and duplicate turns leave no typing timer, placeholders or buttons", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const sent = [];
  let turns = 0;
  const handle = handler({
    ...telegramUI(async (method, body) => {
      sent.push([method, body]);
      return { message_id: 72 };
    }),
    gateway: async () => turns ? { duplicate: true } : { ticket: "once", sessionId: "abc" },
    turn: async () => { turns++; throw new Error("thread/resume"); },
  });
  await handle(privateUpdate);
  await handle(privateUpdate);
  assert.equal(turns, 1);
  t.mock.timers.tick(12000);
  assert.deepEqual(sent.map(([method]) => method), ["sendChatAction", "sendMessage"]);
  assert.ok(!("reply_markup" in sent[1][1]));
  assert.match(sent[1][1].text, /原对话无法恢复/);
});

function update(id, message = {}, user = 1) {
  return { update_id: id, message: { message_id: id, chat: { id: user, type: "private" }, from: { id: user }, ...message } };
}

async function mockRuntime(t, onRequest) {
  const srv = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(srv, "listening");
  t.after(() => {
    for (const ws of srv.clients) ws.terminate();
    srv.close();
  });
  srv.on("connection", (ws) => {
    const emit = (msg) => ws.send(JSON.stringify(msg));
    emit({ method: "argus/session", params: { attached: true, id: "abc" } });
    ws.on("message", (raw) => {
      const req = JSON.parse(raw);
      if (req.method === "initialized") return;
      if (["initialize", "thread/start", "thread/resume"].includes(req.method))
        return emit({ id: req.id, result: { thread: { id: "same" } } });
      onRequest(req, emit);
    });
  });
  return "ws://127.0.0.1:" + srv.address().port + "/ws";
}

const ticket = { ticket: "one", sessionId: "abc", threadId: "same", effort: "persistent" };
const finishTurn = (status, id = "mine") => ({
  method: "turn/completed", params: { threadId: "same", turn: { id, status,
    items: [{ type: "agentMessage", text: "full answer", id: "m" }] } },
});

for (const early of [false, true]) {
  test("cancel interrupts only our exact turn " + (early ? "before" : "after") + " turn/start acknowledgement",
    { timeout: 5000 }, async (t) => {
      const started = Promise.withResolvers(), requested = Promise.withResolvers();
      const sent = [], interrupts = [];
      let stopped = false;
      const wsUrl = await mockRuntime(t, ({ id, method, params }, emit) => {
        if (method === "turn/start") {
          emit(finishTurn("interrupted", "other"));
          const ack = () => emit({ id, result: { turn: { id: "mine" } } });
          if (!early) ack();
          started.resolve(ack);
        } else {
          assert.equal(method, "turn/interrupt");
          interrupts.push(params);
          emit({ id, result: {} });
          emit(finishTurn("interrupted", "other"));
          requested.resolve(emit);
        }
      });
      const handle = handler({
        wsUrl, startTyping: () => () => { stopped = true; },
        gateway: async (req) => {
          assert.equal(req.updateId, 55);
          if (req.action === "chat") return ticket;
          assert.equal(req.action, "verify");
          assert.equal(req.threadId, "same");
          return { ok: true };
        },
        send: async (id, text, markup) => {
          assert.equal(markup, undefined);
          sent.push([id, text]);
        },
      });
      const job = handle(privateUpdate);
      const ack = await started.promise;
      await handle(update(54, { text: "/cancel" }));
      await handle(update(56, { text: "/cancel" }, 2));
      await handle(update(57, { text: "/cancel", date: 1 }));
      await handle(update(58, { text: "/cancel@argus_bot" }));
      await handle(update(59, { text: "/cancel" }));
      if (early) ack();
      const emit = await requested.promise;
      assert.deepEqual(interrupts, [{ threadId: "same", turnId: "mine" }]);
      assert.deepEqual(sent, [[2, "当前没有正在生成的回复。"]]);
      emit(finishTurn("interrupted"));
      await job;
      assert.ok(stopped);
      assert.deepEqual(sent[1], [1, "已停止当前回复。"]);
      await handle(update(60, { text: "/cancel" }));
      assert.equal(sent[2][1], "当前没有正在生成的回复。");
    });
}

test("a changed binding prevents interrupt and the bot never claims success", { timeout: 4000 }, async (t) => {
  const start = Promise.withResolvers(), sent = [];
  const wsUrl = await mockRuntime(t, ({ method, id }, emit) => {
    assert.equal(method, "turn/start");
    emit({ id, result: { turn: { id: "mine" } } });
    start.resolve();
  });
  const handle = handler({ wsUrl, send: async (_, text) => sent.push(text),
    gateway: async ({ action }) => action === "chat" ? ticket : { ok: false } });
  const job = handle(privateUpdate);
  await start.promise;
  await handle(update(56, { text: "/cancel" }));
  await job;
  assert.equal(sent.length, 1);
  assert.match(sent[0], /未能确认中断/);
});

test("cancelling before attach or while collecting a media group never starts inference", async () => {
  const sent = [], req = Promise.withResolvers();
  const handle = handler({
    gateway: () => req.promise,
    turn: () => assert.fail("inference"),
    send: (_, text) => sent.push(text),
  });
  const job = handle(privateUpdate);
  await handle(update(56, { text: "/cancel" }));
  req.resolve(ticket);
  await job;
  const album = handle(update(57, { media_group_id: "42", document: { file_id: "file" } }));
  await handle(update(58, { text: "/cancel" }));
  await album;
  assert.deepEqual(sent, ["已停止当前回复。", "已停止当前回复。"]);
});

const photo = [{ width: 90, height: 80, file_id: "thumb" }, { width: 500, height: 600, file_id: "full" }];
const jpeg = Buffer.from("ffd8ffe0123456", "hex");
const documentItem = { file_name: "../说明\n.txt", file_id: "doc" };

test("album across updates becomes one verified turn with images, files and all captions in message order",
  { timeout: 6000 }, async (t) => {
    const writes = [], turns = [], requests = [], sent = [];
    const wsUrl = await mockRuntime(t, ({ method, params, id }, emit) => {
      if (method === "turn/start") {
        turns.push(params);
        emit({ id, result: { turn: { id: "mine" } } });
        return emit(finishTurn("completed"));
      }
      writes.push({ method, params });
      emit({ id, result: {} });
    });
    const handle = handler({
      wsUrl,
      gateway: async (req) => {
        requests.push(req.action);
        return req.action === "chat" ? { ...ticket, threadId: null } : { ok: true };
      },
      send: (id, text, markup) => sent.push([id, text, markup]),
      download: async (item) => {
        assert.notEqual(item.file_id, "thumb");
        return item.file_id === "full" ? jpeg : Buffer.from("doc");
      },
    });
    const push = (id, item) => handle(update(id, { media_group_id: "g", ...item }));
    const job = push(4, { document: documentItem, caption: "third" });
    await push(2, { photo, caption: "question" });
    await push(3, { photo });
    await push(3, { photo });
    await push(5, { document: documentItem });
    await job;
    assert.deepEqual(sent, [[1, "full answer", undefined]]);
    assert.deepEqual(requests, ["chat", "remember", ...Array(6).fill("verify")]);
    assert.equal(writes.length, 5);
    assert.equal(writes[0].method, "fs/createDirectory");
    const dir = writes[0].params.path;
    assert.match(dir, /^\/workspace\/telegram-[\da-f-]+$/);
    const paths = writes.slice(1).map((w) => w.params.path);
    assert.equal(new Set(paths).size, 4);
    for (const p of paths) {
      assert.ok(p.startsWith(dir + "/"));
      assert.doesNotMatch(p.slice(dir.length + 1), /[\/\n]/);
    }
    assert.equal(writes[1].params.dataBase64, jpeg.toString("base64"));
    assert.equal(turns.length, 1);
    assert.deepEqual(turns[0].input[0], { type: "text", text: "question\n\nthird" });
    assert.ok(turns[0].input[1].text.endsWith(paths.join("\n")));
    assert.deepEqual(turns[0].input.slice(2), paths.slice(0, 2).map((path) => ({ type: "localImage", path })));
  });

test("private single file, photo captions and slash-like captions pass through without command parsing", async () => {
  const seen = [];
  const handle = handler({
    gateway: async ({ action }) => action === "chat" ? ticket : { ok: true },
    send: () => {},
    turn: async (_url, _ticket, text, _remember, { messages }) => {
      seen.push([text, messages[0].message_id]);
      return "ok";
    },
  });
  await handle(update(1, {
    photo, caption: "这个图片有什么？",
    forward_origin: { type: "user", date: 1, sender_user: { id: 31 } },
  }));
  await handle(update(2, { document: documentItem, caption: "/cancel" }));
  await handle(update(3, { document: documentItem }));
  assert.deepEqual(seen, [["这个图片有什么？", 1], ["/cancel", 2], ["", 3]]);
});

test("cancel during download aborts transfer and prevents a turn", { timeout: 4000 }, async (t) => {
  const active = Promise.withResolvers(), sent = [];
  const wsUrl = await mockRuntime(t, () => assert.fail("No writes or inference"));
  const handle = handler({ wsUrl, gateway: async () => ticket,
    send: (_, text) => sent.push(text),
    download: async (_, _limit, signal) => {
      active.resolve();
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    },
  });
  const job = handle(update(73, { photo, caption: "caption" }));
  await active.promise;
  await handle(update(74, { text: "/cancel" }));
  await job;
  assert.deepEqual(sent, ["已停止当前回复。"]);
});

test("getFile stays on Telegram, rejects redirects and truncated or oversized downloads", async (t) => {
  const { telegramDownload } = await import("./attachments.mjs");
  const signal = new AbortController().signal;
  let path = "documents/file_2.txt", body = "abc";
  const download = telegramDownload(async (method, args) => {
    assert.equal(method, "getFile");
    assert.deepEqual(args, { file_id: "opaque" });
    return { file_path: path, file_size: 3 };
  }, "fixture");
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls++;
    assert.equal(url, "https://api.telegram.org/file/botfixture/documents/file_2.txt");
    assert.equal(options.redirect, "error");
    return new Response(body);
  });
  const item = { file_id: "opaque" };
  assert.equal((await download(item, 3, signal)).toString(), body);
  body = "ab";
  await assert.rejects(download(item, 3, signal), /incomplete/);
  body = "abcd";
  await assert.rejects(download(item, 3, signal), /40 MiB/);
  path = "../elsewhere";
  await assert.rejects(download(item, 3, signal), /unavailable/);
  assert.equal(calls, 3);
});

test("size limits, missing access and failed downloads never start partial turns", async () => {
  const { uploadAttachments } = await import("./attachments.mjs");
  const actions = [];
  const options = {
    workspace: "/workspace", signal: new AbortController().signal, verify: async () => true,
    download: async () => { throw new Error("do not expose this"); },
    rpc: async (method, params) => actions.push([method, params]),
  };
  const file = { document: { file_id: "one", file_size: 10 * 1024 ** 2 } };
  for (const messages of [
    Array(11).fill({ document: documentItem }), Array(5).fill(file),
    [{ document: { ...file.document, file_size: file.document.file_size + 1 } }],
  ]) await assert.rejects(uploadAttachments({ ...options, messages }), /10 MiB/);
  await assert.rejects(uploadAttachments({
    ...options, messages: [file], download: async () => jpeg, verify: async () => false,
  }), { status: 409 });
  assert.equal(actions.length, 0);
  await assert.rejects(uploadAttachments({
    ...options, messages: [file, { document: documentItem }],
    download: async (item) => item.file_id === "one" ? jpeg : options.download(),
  }), /附件传输失败/);
  assert.deepEqual(actions.map(([method]) => method), ["fs/createDirectory", "fs/writeFile", "fs/remove"]);
  assert.equal(actions[0][1].path, actions[2][1].path);
});
