import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { createHmac } from "node:crypto";
import { pathToFileURL } from "node:url";
import WebSocket from "ws";

const commands = [
  ["menu", "查看当前会话和切换菜单"],
  ["sessions", "查看我的会话"],
  ["use", "切换会话 /use 会话ID"],
  ["new", "在当前会话开始新对话"],
  ["help", "使用说明"],
].map(([command, description]) => ({ command, description }));
const help = "发送 /menu 或 /sessions 查看会话，/use 会话ID 切换工作区，/new 开始新对话。仅支持私聊文字。";
const unlinked = "当前 Telegram 账号尚未绑定。请在 Argus 概览页生成一次性指令，再私聊发给我。";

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
export function chat(base, { ticket, sessionId, threadId }, text, remember) {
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
    const timer = setTimeout(() => finish(null, "timeout"), 15 * 60 * 1000);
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
          if (threadId) rpc("thread/resume", { threadId });
          else rpc("thread/start", { cwd: "/workspace", approvalPolicy: "never", sandbox: "danger-full-access" });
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
            input: [{ type: "text", text }],
            cwd: "/workspace",
            approvalPolicy: "never",
            sandboxPolicy: { type: "dangerFullAccess" },
          });
        } else if (stage === "turn/start") {
          turnId = msg.result?.turn?.id;
          if (!turnId) return finish(null, "turn");
          stage = "running";
          early.forEach(event);
        }
      } catch {
        finish(null, "protocol");
      }
    });
  });
}

function menu(data) {
  if (!data.sessions?.length) return "暂无可用会话，请先在 Argus 工作台创建或启动一个会话。";
  const current = data.sessions.find((s) => s.id === data.sessionId);
  return [
    current ? "当前会话为 " + (current.name || current.id) + "。直接发送文字即可继续对话。" : "请选择一个会话。",
    "点击切换会话，✓ 表示当前会话",
    ...data.sessions.map((s) => "/use_" + s.id + "  " + (s.name || "") + (s.id === data.sessionId ? " ✓" : "")),
  ].join("\n");
}

export function handler({ gateway, send, wsUrl, turn = chat }) {
  const busy = new Map();
  return async (update) => {
    const msg = update?.message,
      id = msg?.from?.id,
      updateId = update?.update_id;
    if (
      msg?.chat?.type !== "private" ||
      msg.from?.is_bot ||
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      id !== msg.chat.id ||
      !Number.isSafeInteger(updateId)
    )
      return;
    // Do not execute hours-old instructions after an outage.
    if (msg.date && Date.now() / 1000 - msg.date > 1800) return;
    const text = msg.text?.trim();
    const reply = async (value) => {
      for (const part of splitText(value)) await send(id, part);
    };
    if (!text) return reply("目前只支持文字消息。");
    const [raw, arg] = text.split(/\s+/, 2);
    const command = raw.split("@")[0].toLowerCase();
    if (command === "/help") return reply(help);
    if (busy.has(id)) {
      if (busy.get(id) !== updateId) await reply("当前请求仍在处理中，请稍后再试。");
      return;
    }
    busy.set(id, updateId);
    const request = (action, extra = {}) => gateway({ action, telegramUserId: id, updateId, ...extra });
    try {
      if (command === "/start" && arg) {
        await request("link", { code: arg });
        return await reply("绑定成功。发送 /sessions 查看并选择工作区。");
      }
      if (["/menu", "/sessions", "/start", "/list"].includes(command)) {
        const r = await request("list");
        if (!r.duplicate) await reply(menu(r));
        return;
      }
      if (command === "/use" || command.startsWith("/use_")) {
        const sessionId = command === "/use" ? arg : command.slice(5);
        if (!sessionId) return await reply("请发送 /sessions 选择会话。");
        const r = await request("select", { sessionId });
        if (!r.duplicate) await reply("已切换到 " + r.sessionId + "。");
        return;
      }
      if (command === "/new") {
        const r = await request("new");
        if (!r.duplicate) await reply(r.sessionId ? "下一条消息将在当前工作区开启新对话。" : menu(r));
        return;
      }
      if (text.startsWith("/")) return await reply(help);
      const r = await request("chat");
      if (r.duplicate) return;
      if (!r.ticket) return await reply(menu(r));
      let threadId = r.threadId;
      const output = await turn(wsUrl, r, msg.text, async (id) => {
        threadId = id;
        await request("remember", { sessionId: r.sessionId, threadId });
      });
      if ((await request("verify", { sessionId: r.sessionId, threadId })).ok) await reply(output);
      else return;
      console.log("Telegram turn delivered");
    } catch (e) {
      console.warn("Telegram request failed", e.status || "turn");
      const message =
        e.status === 403
          ? unlinked
          : e.status === 409
            ? "绑定或会话已改变，请检查概览页并重新获取指令。"
            : e.status === 404
              ? "会话不可用。请发送 /sessions 重新选择。"
              : e.message === "thread/resume"
                ? "原对话无法恢复，请发送 /new 开始新对话。"
                : "请求未能完成，请在工作台检查对话状态后再试。";
      await reply(message);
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
  const updates = await api("getUpdates", { offset, timeout, allowed_updates: ["message"] });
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
  async function post(url, body, headers = {}) {
    const r = await fetch(url, {
      method: "POST",
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(35000),
      headers: { "Content-Type": "application/json", ...headers },
    });
    if (!r.ok) throw Object.assign(new Error("request failed"), { status: r.status });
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
  async function api(method, body = {}) {
    const response = await post("https://api.telegram.org/bot" + token + "/" + method, body).catch((e) => {
      throw Object.assign(new Error("Telegram " + method), { status: e.status });
    });
    if (!response.ok) throw new Error("Telegram unavailable");
    return response.result;
  }
  const info = await api("getMe");
  if (!info.is_bot) throw new Error("expected a Telegram bot");
  await receivePrivately(api, env);
  await api("setMyCommands", { commands });
  await gateway({ action: "ready", username: info.username });
  const send = (id, text) => api("sendMessage", { chat_id: id, text, link_preview_options: { is_disabled: true } });
  const handle = handler({ gateway, send, wsUrl: env.ARGUS_GATEWAY_WS_URL });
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
      if (!failures++) console.warn("Telegram receiving interrupted", e.status || "network");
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
