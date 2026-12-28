import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { createHmac } from "node:crypto";
import { pathToFileURL } from "node:url";
import WebSocket from "ws";

export function splitText(text) {
  const parts = [];
  let part = "";
  for (const char of text) {
    if (part.length + char.length > 4000) {
      parts.push(part);
      part = "";
    }
    part += char;
  }
  if (part) parts.push(part);
  return parts;
}

// One user-initiated turn on one already-owned Session. The shared gateway may
// broadcast other turns, so never forward an item on thread ID alone.
export function chat(base, { ticket, sessionId, threadId, model, effort }, text, remember) {
  const url = new URL(base);
  url.searchParams.set("session", sessionId);
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Authorization: "Bearer " + ticket }, handshakeTimeout: 30000 });
    let stage = "attach",
      turnId,
      seq = 0,
      settled = false;
    const early = [],
      final = new Map();
    // Keep setup bounded even for Persistent. Extend only an accepted long-running turn.
    let timer = setTimeout(() => finish(null, "timeout"), 15 * 60 * 1000);
    function finish(value, reason) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (reason) reject(new Error(reason));
      else resolve(value);
      ws.close();
    }
    function rpc(method, params) {
      stage = method;
      ws.send(JSON.stringify({ id: ++seq, method, params }));
    }
    function event({ method, params: p }) {
      if (!p || p.threadId !== threadId) return;
      if (stage === "turn/start" && !turnId) {
        if (method === "turn/completed" || method === "item/completed") early.push({ method, params: p });
        return;
      }
      if (!turnId || (p.turnId ?? p.turn?.id) !== turnId) return;
      if (
        method === "item/completed" &&
        p.item?.type === "agentMessage" &&
        (!p.item.phase || p.item.phase === "final_answer") &&
        p.item.text?.trim()
      ) {
        final.set(p.item.id, p.item.text);
      }
      if (method === "turn/completed") {
        if (p.turn?.status !== "completed") return finish(null, "turn");
        for (const item of p.turn.items ?? []) {
          if (item.type === "agentMessage" && (!item.phase || item.phase === "final_answer") && item.text?.trim())
            final.set(item.id, item.text);
        }
        finish([...final.values()].join("\n\n") || "已完成，没有文字回复。");
      }
    }
    ws.on("error", () => finish(null, "transport"));
    ws.on("close", () => finish(null, "disconnect"));
    ws.on("message", async (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (settled) return;
        if (msg.method === "argus/session") {
          if (stage !== "attach" || !msg.params?.attached || msg.params.id !== sessionId)
            return finish(null, "identity");
          rpc("initialize", { clientInfo: { name: "argus_telegram", version: "1.0.0" } });
          return;
        }
        if (msg.method) {
          if (msg.id !== undefined) {
            if (msg.params?.threadId === threadId && threadId)
              ws.send(
                JSON.stringify({
                  id: msg.id,
                  error: { code: -32601, message: "Use the web workbench for interactive requests" },
                }),
              );
          } else event(msg);
          return;
        }
        if (!seq || msg.id !== seq) return;
        if (msg.error) return finish(null, stage);
        if (stage === "initialize") {
          ws.send(JSON.stringify({ method: "initialized" }));
          if (threadId) rpc("thread/resume", { threadId, model });
          else rpc("thread/start", { cwd: "/workspace", approvalPolicy: "never", sandbox: "danger-full-access", model });
        } else if (stage === "thread/start" || stage === "thread/resume") {
          const id = msg.result?.thread?.id;
          if (!id || (threadId && threadId !== id)) return finish(null, "thread");
          if (!threadId) {
            threadId = id;
            await remember(threadId);
            if (settled) return;
          }
          rpc("turn/start", {
            threadId,
            model,
            effort,
            input: [{ type: "text", text }],
            cwd: "/workspace",
            approvalPolicy: "never",
            sandboxPolicy: { type: "dangerFullAccess" },
          });
        } else if (stage === "turn/start") {
          turnId = msg.result?.turn?.id;
          if (!turnId) return finish(null, "turn");
          stage = "running";
          if (effort === "persistent") {
            clearTimeout(timer);
            timer = setTimeout(() => finish(null, "timeout"), (24 * 60 + 15) * 60 * 1000);
          }
          early.forEach(event);
        }
      } catch {
        finish(null, "protocol");
      }
    });
  });
}

const button = (text, callback_data) => ({ text, callback_data });
const keyboard = (...rows) => ({ inline_keyboard: rows });
const back = keyboard([button("返回会话菜单", "page:0")]);
const help =
  "点工作区名称切换会话，✓ 表示当前工作区。直接发送文字即可聊天。切回工作区会续接原对话。\n\n点「切换模型」或「思考级别」调整当前工作区，下一条消息生效。支持持续模式的模型会在思考级别中显示该选项。\n\n点「新对话」可在当前工作区重新开始，已有文件和对话历史会保留。";
const pageSize = 8;
const effortLabels = new Map([
  ["none", "关闭"], ["minimal", "最低"], ["low", "低"], ["medium", "中"], ["high", "高"],
  ["xhigh", "极高"], ["max", "最高"], ["ultra", "Ultra"], ["persistent", "∞ 持续模式"],
]);
const effortLabel = (id) => effortLabels.get(id) ?? id;
const modelLabel = ({ model, effort }) => [model, effortLabel(effort)].filter(Boolean).join(" · ");

function menu(data, page, notice, web) {
  const sessions = data.sessions ?? [];
  const current = sessions.find((s) => s.id === data.sessionId);
  const label = (s) => s.name?.trim() || s.id;
  const rows = [];
  if (sessions.length) {
    const pages = Math.ceil(sessions.length / pageSize);
    const selectedPage = Math.floor(sessions.indexOf(current) / pageSize);
    page = Math.max(0, Math.min(page ?? selectedPage, pages - 1));
    const visible = sessions.slice(page * pageSize, (page + 1) * pageSize);
    for (const s of visible) {
      const name = label(s);
      const duplicate = sessions.some((other) => other.id !== s.id && label(other) === name);
      rows.push([button((s === current ? "✓  " : "") + name + (duplicate ? " · " + s.id : ""), "use:" + s.id)]);
    }
    if (pages > 1) {
      const nav = [];
      if (page > 0) nav.push(button("‹ 上一页", "page:" + (page - 1)));
      if (page + 1 < pages) nav.push(button("下一页 ›", "page:" + (page + 1)));
      rows.push(nav);
    }
  } else if (web) {
    rows.push([{ text: "打开工作台", url: web + "/workbench" }]);
  }
  if (current) {
    rows.push([button("＋ 新对话", "ask:" + current.id)]);
    rows.push([button("切换模型", "models:" + current.id + ":0"), button("思考级别", "efforts:" + current.id + ":0")]);
  }
  rows.push([button("API 设置", "api:0")]);
  rows.push([button("刷新", "page:" + (page ?? 0)), button("使用说明", "help")]);
  const title = current ? "当前工作区 · " + label(current) : sessions.length ? "选择工作区" : "暂无可用工作区";
  const tip = !sessions.length
    ? "请先在工作台创建或启动会话，再点刷新。"
    : current
      ? "直接发文字聊天，点下方名称切换工作区。"
      : "点下方名称，选择要聊天的工作区。";
  return { text: [notice, title, current && modelLabel(data), tip].filter(Boolean).join("\n"), markup: keyboard(...rows) };
}

function modelMenu(data, levels, page, changed) {
  const { sessionId: sid, model, effort, models, efforts, defaultChoice } = data;
  const items = levels ? efforts : models;
  const selected = levels ? effort : model;
  const prefix = (levels ? "efforts:" : "models:") + sid + ":";
  const pages = Math.ceil(items.length / pageSize);
  page = Math.max(0, Math.min(page, pages - 1));
  const rows = items.slice(page * pageSize, (page + 1) * pageSize).map(({ id, choice }) => {
    const name = levels ? effortLabel(id) : id;
    return [button((selected === id ? "✓  " : "") + name, "pick:" + sid + ":" + choice)];
  });
  const nav = [];
  if (page > 0) nav.push(button("‹ 上一页", prefix + (page - 1)));
  if (page + 1 < pages) nav.push(button("下一页 ›", prefix + (page + 1)));
  if (nav.length) rows.push(nav);
  rows.push([
    levels ? button("切换模型", "models:" + sid + ":0") : button("思考级别", "efforts:" + sid + ":0"),
    button("恢复默认", "pick:" + sid + ":" + defaultChoice),
  ]);
  rows.push([button("刷新", prefix + page), button("返回会话菜单", "page:0")]);
  const text = [
    levels ? "思考级别" : "切换模型",
    "当前 · " + modelLabel(data),
    changed ? "已保存，下一条消息生效。" : "仅影响当前工作区的 Telegram 对话。",
    levels && !efforts.length ? "此模型不支持调整思考级别。" : "",
    levels && efforts.some((e) => e.id === "persistent")
      ? "持续模式适合长任务，可能消耗更多用量。选择其他级别即可关闭。"
      : !levels && !data.supportsPersistent ? "当前工作区的 Codex 模型列表未提供持续模式。" : "",
  ].filter(Boolean).join("\n");
  return { text, markup: keyboard(...rows) };
}

function providerMenu({ providers, account }, page, web) {
  const current = providers.find((p) => p.selected);
  const zero = providers.find((p) => p.id === "0-0.pro");
  const available = providers.filter((p) => p.ready);
  const label = (p) => (p.id === "0-0.pro" ? "0-0" : p.id === "gateway" ? "Argus 网关" : "自定义 · " + p.name);
  const rows = [];
  const settings = web && web + "/api-keys#telegramAccount=" + encodeURIComponent(account);
  if (zero && settings && !zero.ready) rows.push([{ text: "登录 0-0 并设为默认", url: settings }]);
  const pages = Math.ceil(available.length / pageSize);
  page = Math.max(0, Math.min(page, pages - 1));
  for (const p of available.slice(page * pageSize, (page + 1) * pageSize)) {
    const name = label(p);
    rows.push([button((p.selected ? "✓  " : "") + name, "provider:" + p.choice)]);
  }
  const nav = [];
  if (page > 0) nav.push(button("‹ 上一页", "api:" + (page - 1)));
  if (page + 1 < pages) nav.push(button("下一页 ›", "api:" + (page + 1)));
  if (nav.length) rows.push(nav);
  if (settings) rows.push([{ text: "管理服务商与密钥", url: settings }]);
  rows.push([button("刷新", "api:" + page), button("返回会话菜单", "page:0")]);
  const text = [
    "API 设置",
    "当前默认 · " + (current?.ready ? label(current) : "未配置"),
    "点击服务商后，所有工作区的新请求都会使用它。",
    zero && !zero.ready && settings ? "在网页授权 0-0 后，返回这里点「刷新」。" : "",
    "请勿在聊天中发送 API 密钥。",
  ]
    .filter(Boolean)
    .join("\n");
  return { text, markup: keyboard(...rows) };
}

// Keep the native menu small. Old private-chat and Chinese scopes take
// precedence over the default menu and may still advertise retired commands.
export async function installMenu(api) {
  const commands = [{ command: "menu", description: "打开会话菜单" }];
  for (const type of ["default", "all_private_chats"]) {
    for (const language_code of [undefined, "zh"]) {
      await api("setMyCommands", { commands, scope: { type }, language_code });
    }
  }
  await api("setChatMenuButton", { menu_button: { type: "commands" } });
}

// A repeated edit targets the same message. A lost sendMessage acknowledgement
// is ambiguous: only retry creation after a definite rejection or connect failure.
const beforeConnect = new Set([
  "EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT",
]);

export function telegramUI(api, wait = sleep) {
  async function write(method, body, recheck) {
    const editing = method === "editMessageText";
    for (let attempt = 0; ; attempt++) {
      try {
        return await api(method, body);
      } catch (e) {
        if (editing && e.unchanged) return;
        const retryable =
          e.status === 429 ||
          beforeConnect.has(e.code) ||
          (editing && (!e.status || e.status >= 500 || e.status === 408));
        if (!e.telegram || !retryable || attempt >= 3 || e.retryAfter > 15) throw e;
        const delay = Math.max(500 * 3 ** attempt, (e.retryAfter || 0) * 1000);
        console.warn("Telegram delivery retry", method, e.status || e.code || "network", attempt + 1);
        await wait(delay);
        if (recheck && !(await recheck())) throw Object.assign(new Error("Selection changed"), { status: 409 });
      }
    }
  }
  const payload = (id, text, markup) => ({
    chat_id: id,
    text,
    ...(markup && { reply_markup: markup }),
    link_preview_options: { is_disabled: true },
  });
  const send = (id, text, markup, recheck) => write("sendMessage", payload(id, text, markup), recheck);
  return {
    send,
    startTyping(id) {
      const controller = new AbortController();
      let pending = false;
      async function refresh() {
        if (pending || controller.signal.aborted) return;
        pending = true;
        try {
          await api("sendChatAction", { chat_id: id, action: "typing" }, controller.signal);
        } catch (e) {
          // The indicator is optional. Stop refreshing on rejection or rate limiting.
          if (e.status >= 400 && e.status < 500) clearInterval(timer);
        } finally {
          pending = false;
        }
      }
      // Telegram clears the action after at most five seconds or on delivery.
      const timer = setInterval(refresh, 4000);
      void refresh();
      return () => {
        clearInterval(timer);
        controller.abort();
      };
    },
    async edit(id, messageId, text, markup) {
      try {
        await write("editMessageText", { ...payload(id, text, markup), message_id: messageId });
      } catch (e) {
        if (e.status !== 400) throw e;
        // The original panel may no longer be editable.
        await send(id, text, markup);
      }
    },
    async answer(id, text) {
      try {
        await api("answerCallbackQuery", { callback_query_id: id, text });
      } catch {
        console.warn("Telegram button acknowledgement unavailable");
      }
    },
  };
}

export function handler({ gateway, send, edit, answer, startTyping, botId, publicBase, wsUrl, turn = chat }) {
  const busy = new Map();
  const web = URL.canParse(publicBase) && new URL(publicBase).protocol === "https:" ? new URL(publicBase).origin : null;
  return async (update) => {
    const cb = update?.callback_query;
    const msg = cb ? cb.message : update?.message;
    const sender = cb ? cb.from : msg?.from;
    const id = sender?.id;
    const updateId = update?.update_id;
    if (
      msg?.chat?.type !== "private" ||
      sender?.is_bot ||
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      id !== msg.chat.id ||
      !Number.isSafeInteger(updateId) ||
      updateId < 0 ||
      (cb && (!cb.id || !botId || msg.from?.id !== botId || !Number.isSafeInteger(msg.message_id) || msg.date === 0))
    ) {
      if (cb?.id) await answer(cb.id, "请在机器人私聊中打开菜单。");
      return;
    }
    // Callback message dates refer to the panel, not the time of the tap.
    if (!cb && msg.date && Date.now() / 1000 - msg.date > 1800) return;
    if (busy.has(id)) {
      const wait = "当前请求仍在处理中，请稍后再试。";
      if (cb) await answer(cb.id, wait);
      else if (busy.get(id) !== updateId) await send(id, wait);
      return;
    }
    busy.set(id, updateId);
    const key = cb?.data ?? "";
    const known =
      /^(open|help|provider:[a-f0-9]{32}|api:\d{1,6}|page:\d{1,6}|(?:use|ask):[a-f0-9]{12}|new:[a-f0-9]{12}:\d{1,16}|(?:models|efforts):[a-f0-9]{12}:\d{1,6}|pick:[a-f0-9]{12}:[a-f0-9]{32})$/.test(
        key,
      );
    const panel = cb && known && key !== "open";
    // Buttons on older answers still open a separate menu.
    const show = (text, markup) => (panel ? edit(id, msg.message_id, text, markup) : send(id, text, markup));
    let stage = "update";
    const text = msg.text?.trim();
    const chatting = !cb && !text?.startsWith("/");
    const request = (action, extra = {}) => {
      stage = action;
      return gateway({ action, telegramUserId: id, updateId, ...extra });
    };
    const render = async (data, page, notice) => {
      if (data.duplicate) return;
      const view = menu(data, page, notice, web);
      await show(view.text, view.markup);
    };
    try {
      if (cb) {
        void answer(cb.id, !known ? "旧菜单已更新。" : undefined);
        if (key === "help") return await show(help, back);
        const [action, sid, version] = known ? key.split(":") : [];
        if (action === "models" || action === "efforts" || action === "pick") {
          const changed = action === "pick";
          const data = changed
            ? await request("select_model", { sessionId: sid, choice: version })
            : await request("models", { sessionId: sid });
          if (data.duplicate) return;
          const view = modelMenu(data, action !== "models", changed ? 0 : Number(version), changed);
          return await show(view.text, view.markup);
        }
        if (action === "api" || action === "provider") {
          const data =
            action === "provider" ? await request("select_provider", { choice: sid }) : await request("providers");
          if (data.duplicate) return;
          const view = providerMenu(data, action === "api" ? Number(sid) : 0, web);
          return await show(view.text, view.markup);
        }
        if (action === "use") return await render(await request("select", { sessionId: sid }));
        if (action === "new") {
          const result = await request("new", { expectedSessionId: sid, expectedUpdateId: Number(version) });
          return await render(result, undefined, "下一条消息将开启新对话。");
        }
        const data = await request("list");
        if (data.duplicate) return;
        if (action === "ask") {
          const current = data.sessions.find((s) => s.id === sid && s.id === data.sessionId);
          if (!current) return await render(data, undefined, "工作区已改变，请重新选择。");
          if (!Number.isSafeInteger(data.menuVersion)) return await show("正在更新服务，请稍后再试。", back);
          return await show(
            "在 " + (current.name || sid) + " 开启新对话？\n当前对话历史和工作区文件都会保留。",
            keyboard([button("确认新建", "new:" + sid + ":" + data.menuVersion), button("取消", "page:0")]),
          );
        }
        return await render(data, action === "page" ? Number(sid) : undefined);
      }

      if (!text) return await send(id, "目前只支持私聊文字。");
      const [raw, arg] = text.split(/\s+/, 2);
      const command = raw.split("@")[0].toLowerCase();
      if (command === "/start" && arg && arg !== "menu") {
        await request("link", { code: arg });
        return await send(id, "绑定成功。请打开 Telegram 菜单选择工作区。");
      }
      if (command === "/help") return await send(id, help);
      if ((command === "/use" && arg) || command.startsWith("/use_")) {
        const sessionId = command === "/use" ? arg : command.slice(5);
        return await render(await request("select", { sessionId }));
      }
      if (command === "/new") {
        const r = await request("new");
        if (!r.duplicate) await send(id, r.sessionId ? "下一条消息将开启新对话。" : "请先选择工作区。");
        return;
      }
      if (text.startsWith("/")) return await render(await request("list"));
      const r = await request("chat");
      if (r.duplicate) return;
      if (!r.ticket) {
        const notice = r.sessions?.length
          ? "请先打开 Telegram 菜单，选择要聊天的工作区。"
          : "暂无可用工作区，请先在 Argus 创建或启动会话。";
        return await send(id, notice);
      }
      let threadId = r.threadId;
      stage = "turn";
      const stopTyping = startTyping?.(id);
      let output;
      try {
        output = await turn(wsUrl, r, msg.text, async (newThread) => {
          threadId = newThread;
          await request("remember", { sessionId: r.sessionId, threadId });
          stage = "turn";
        });
      } finally {
        stopTyping?.();
      }
      const verify = async () => (await request("verify", { sessionId: r.sessionId, threadId })).ok;
      for (const part of splitText(output)) {
        if (!(await verify())) return;
        await send(id, part, undefined, verify);
      }
      console.log("Telegram turn delivered");
    } catch (e) {
      if (e.telegram) {
        console.warn("Telegram delivery failed", e.method, e.status || e.code || "network");
        return;
      }
      console.warn("Telegram request failed", stage, e.status || e.cause?.code || "failed");
      if (e.status === 412) return await show("模型或思考级别已不可用，请在会话菜单重新选择。");
      if ((stage === "models" || stage === "select_model") && e.status !== 409 && e.status !== 403) {
        return await show("暂时无法读取可用模型，请检查工作区和 API 设置后重试。", back);
      }
      if (e.status === 403) {
        const markup = !chatting && web
          ? keyboard([{ text: "前往 Argus 绑定", url: web + "/dashboard" }], [button("已绑定，打开菜单", "page:0")])
          : undefined;
        return await show("当前 Telegram 账号尚未绑定。请在 Argus 概览页选择「绑定 Telegram」。", markup);
      }
      const message =
        e.status === 409
          ? cb
            ? "菜单已过期，请重新打开。"
            : "绑定或会话已改变，请检查概览页。"
          : e.status === 404
            ? "工作区不可用，请重新选择。"
            : e.message === "thread/resume"
              ? "原对话无法恢复。你可以在会话菜单中选择「新对话」。"
              : "请求未能完成，请在工作台检查对话状态后再试。";
      await show(message, panel ? back : undefined);
    } finally {
      busy.delete(id);
    }
  };
}

// The only public identity of the bot is its Telegram username. It needs
// outbound HTTPS and private gateway access, with no Internet-facing webhook.
export async function receivePrivately(api, env) {
  const previous = await api("getWebhookInfo");
  if (!previous.url) return;
  const owned = env.TELEGRAM_WEBHOOK_URL || (env.FUGUE_APP_URL && new URL("/telegram/webhook", env.FUGUE_APP_URL).href);
  if (previous.url !== owned) throw new Error("unexpected webhook destination");
  await api("deleteWebhook", { drop_pending_updates: false });
  if ((await api("getWebhookInfo")).url) throw new Error("webhook still active");
}

export async function pollOnce(api, handle, offset, timeout) {
  const updates = await api("getUpdates", { offset, timeout, allowed_updates: ["message", "callback_query"] });
  for (const update of updates) {
    if (!Number.isSafeInteger(update.update_id) || update.update_id < offset) continue;
    // Keep other chats responsive while Codex is running. The gateway
    // records update IDs before issuing any single-use turn ticket.
    void handle(update).catch(() => console.warn("Telegram message delivery unavailable"));
    offset = update.update_id + 1;
  }
  return { offset, received: updates.length };
}

function listener(ready) {
  return createServer((req, res) => {
    const route = req.method === "GET" && ["/", "/healthz", "/readyz"].includes(req.url);
    const status = !route ? 404 : ready() ? 200 : 503;
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: status === 200 }));
  });
}

async function start() {
  const env = process.env;
  if (!env.ARGUS_TOKEN) throw new Error("missing service configuration");
  const auth = createHmac("sha256", env.ARGUS_TOKEN).update("argus-telegram-v1").digest("hex");
  async function post(url, body, headers = {}, signal = AbortSignal.timeout(35000)) {
    const r = await fetch(url, {
      method: "POST",
      body: JSON.stringify(body),
      redirect: "error",
      signal,
      headers: { "Content-Type": "application/json", ...headers },
    });
    if (!r.ok) {
      const detail = await r.json().catch(() => null);
      const unchanged = r.status === 400 && detail?.description?.includes("message is not modified");
      const retryAfter = detail?.parameters?.retry_after;
      throw Object.assign(new Error("request failed"), { status: r.status, unchanged, retryAfter });
    }
    return await r.json();
  }
  const gateway = (body) =>
    post(new URL("/internal/telegram", env.ARGUS_GATEWAY_HTTP_URL), body, { Authorization: "Bearer " + auth });
  let token;
  const socketURL = new URL(env.ARGUS_GATEWAY_WS_URL);
  if (!["ws:", "wss:"].includes(socketURL.protocol)) throw new Error("invalid websocket configuration");
  // A simultaneous gateway release can temporarily have no ready endpoint.
  for (const delay of [0, 2000, 5000, 10000, 20000]) {
    if (delay) await sleep(delay);
    try {
      token = (await gateway({ action: "config" })).token;
      break;
    } catch (e) {
      if (delay === 20000 || (e.status && e.status < 500 && e.status !== 404))
        throw Object.assign(new Error("gateway configuration"), { status: e.status });
    }
  }
  if (!token) throw new Error("missing Telegram configuration");
  async function api(method, body = {}, signal) {
    // Long polling needs more time than a single delivery attempt.
    const delivery = method === "sendMessage" || method === "editMessageText";
    const timeout = method === "sendChatAction" ? 3000 : delivery ? 8000 : 35000;
    const deadline = AbortSignal.timeout(timeout);
    try {
      const url = "https://api.telegram.org/bot" + token + "/" + method;
      const response = await post(url, body, {}, signal ? AbortSignal.any([signal, deadline]) : deadline);
      if (!response?.ok) {
        throw Object.assign(new Error("Telegram unavailable"), {
          status: response?.error_code,
          retryAfter: response?.parameters?.retry_after,
        });
      }
      return response.result;
    } catch (e) {
      throw Object.assign(new Error("Telegram " + method), {
        telegram: true,
        method,
        code: e.cause?.code || (e.name === "TimeoutError" ? "timeout" : undefined),
        status: e.status,
        unchanged: e.unchanged,
        retryAfter: e.retryAfter,
      });
    }
  }
  const info = await api("getMe");
  if (!info.is_bot) throw new Error("expected a Telegram bot");
  await receivePrivately(api, env);
  await installMenu(api);
  await gateway({ action: "ready", username: info.username });
  const handle = handler({
    gateway,
    ...telegramUI(api),
    botId: info.id,
    publicBase: env.ARGUS_PUBLIC_BASE_URL,
    wsUrl: env.ARGUS_GATEWAY_WS_URL,
  });
  let healthyAt = 0;
  listener(() => Date.now() - healthyAt < 90000).listen(Number(env.PORT || 8080), "0.0.0.0");
  let offset = 0,
    failures = 0;
  for (;;) {
    try {
      const batch = await pollOnce(api, handle, offset, healthyAt ? 25 : 0);
      offset = batch.offset;
      if (!healthyAt)
        console.log(
          "Telegram ready",
          JSON.stringify({ username: info.username, delivery: "getUpdates", received: batch.received }),
        );
      else if (failures) console.log("Telegram receiving again");
      healthyAt = Date.now();
      failures = 0;
    } catch (e) {
      if (e.status === 401 || e.status === 403) throw e;
      if (!failures++) console.warn("Telegram receiving interrupted", e.status || e.code || "network");
      // A rolling deployment can briefly have two receivers. Give the
      // replacement time to become ready before requesting another batch.
      await sleep(e.status === 409 ? 30000 : Math.min(30000, 1000 * 2 ** Math.min(failures, 5)));
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  start().catch((err) => {
    console.error("Telegram startup failed", err.constructor === Error ? err.message : err.name, err.status || "");
    process.exit(1);
  });
