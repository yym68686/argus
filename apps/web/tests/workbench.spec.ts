import { expect, test, type Page } from "@playwright/test";
import { mockGateway } from "./gateway";

async function interactiveGateway(page: Page, { fresh = false, unavailable = false, delayed = false } = {}) {
  await mockGateway(page);
  const calls: string[] = [];
  const inputs: unknown[] = [];
  let connections = 0;
  let release = () => {};
  if (fresh) await page.route("**/sessions", (route) => route.fulfill({ json: { ok: true,
    sessions: connections ? [{ sessionId: "new-session", name: "New machine" }] : [],
  } }));
  await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
    connections++;
    socket.send(JSON.stringify({ method: "argus/runtime/status", params: { phase: "provisioning" } }));
    socket.send(JSON.stringify({ method: "argus/session", params: { id: fresh ? "new-session" : "session-a" } }));
    socket.onMessage((wire) => {
      const { id, method, params } = JSON.parse(String(wire));
      if (typeof id !== "number") return;
      calls.push(method);
      if (method === "turn/interrupt") expect(params).toEqual({ threadId: fresh ? "new-thread" : "second", turnId: "turn-1" });
      const fail = (message: string) => socket.send(JSON.stringify({ id, error: { code: 500, message } }));
      const reply = (result: unknown) => socket.send(JSON.stringify({ id, result }));
      const first = calls.indexOf(method) === calls.length - 1;
      if (method === "turn/start") inputs.push({threadId: params.threadId, text: params.input[0].text});
      if (unavailable && first) {
        if (method === "thread/list") return fail("History unavailable");
        if (method === "thread/resume") return fail("Cannot resume thread");
        if (method === "turn/start") return fail("Message rejected");
      }
      if (method === "thread/list") return reply({ data: fresh ? [] : [
        { id: "first", preview: "First conversation" },
        { id: "second", preview: "Second conversation" },
      ] });
      if (method === "thread/resume" && delayed && params.threadId === "first") {
        release = () => reply({ thread: { id: "first" } });
        return;
      }
      if (method === "thread/read") return reply({ thread: { id: params.threadId, turns: [] } });
      if (method.startsWith("thread/")) return reply({ thread: { id: params.threadId || "new-thread" } });
      if (method === "turn/start") {
        reply({ turn: { id: "turn-1" } });
        socket.send(JSON.stringify({ method: "item/agentMessage/delta", params: {
          threadId: params.threadId, turnId: "turn-1", delta: "Message received",
        } }));
        return;
      }
      reply({});
    });
  });
  await page.goto("/workbench");
  return { calls, inputs, connections: () => connections, release: () => release() };
}

test("a disabled Pod remains visible without opening a socket on login", async ({ page }) => {
  await mockGateway(page);
  await page.route("**/sessions", (route) => route.fulfill({ json: {
    sessions: [{ sessionId: "inactive", name: "Offline machine", status: "disabled" }],
  } }));
  let connections = 0;
  await page.routeWebSocket(/\/ws(?:\?|$)/, () => { connections++; });
  await page.goto("/workbench");
  await expect(page.getByRole("button", { name: "Offline machine", exact: true })).toBeDisabled();
  await expect(page.getByText("Disabled", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "New conversation" })).toBeVisible();
  expect(connections).toBe(0);
});

test("a fresh Workbench provisions just one socket, initialization and thread", async ({ page }) => {
  const gateway = await interactiveGateway(page, { fresh: true });
  const editor = page.getByRole("textbox", { name: "Message Argus" });
  await expect(page.getByRole("heading", { name: "New conversation" })).toBeVisible();
  expect(gateway.connections()).toBe(0);
  await editor.fill("  Hello\n  world");
  await editor.press("Enter");
  await expect(page.getByText("Message received")).toBeVisible();
  expect(gateway.connections()).toBe(1);
  for (const name of ["initialize", "thread/start", "turn/start"]) {
    expect(gateway.calls.filter((method) => method === name)).toHaveLength(1);
  }
  expect(gateway.calls.some((name) => name.startsWith("argus/"))).toBe(false);
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect.poll(() => gateway.calls.includes("turn/interrupt")).toBe(true);
  expect(gateway.inputs).toEqual([{ threadId: "new-thread", text: "  Hello\n  world" }]);
});

test("failed history and message requests are recoverable without changing threads", async ({ page }) => {
  const gateway = await interactiveGateway(page, { unavailable: true });
  const retry = page.getByRole("button", { name: "Retry" });
  await expect(retry).toBeVisible();
  expect(gateway.calls).toEqual(["initialize", "thread/list"]);
  await retry.click();
  const row = page.getByRole("button", { name: "First conversation", exact: true });
  await row.click();
  await expect(page.getByText("Cannot resume thread")).toBeVisible();
  await expect(row).toHaveAttribute("aria-pressed", "false");
  expect(gateway.calls).not.toContain("thread/start");
  await row.click();
  await expect(row).toHaveAttribute("aria-pressed", "true");
  const editor = page.getByRole("textbox", { name: "Message Argus" });
  await editor.fill("Retry this draft");
  await editor.press("Enter");
  await expect(page.getByText("Message rejected")).toBeVisible();
  await expect(editor).toHaveValue("Retry this draft");
  const chat = page.getByRole("region", { name: "Conversation" });
  await expect(chat.getByText("Retry this draft")).toHaveCount(0);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(chat.getByText("Message received")).toBeVisible();
  await expect(chat.getByText("Retry this draft")).toHaveCount(1);
  expect(gateway.calls.filter((method) => method === "initialize")).toHaveLength(1);
  expect(gateway.calls).not.toContain("thread/start");
});

test("a slow thread response cannot take focus from the new selection", async ({ page }) => {
  const gateway = await interactiveGateway(page, { delayed: true });
  await page.getByRole("button", { name: "First conversation", exact: true }).click();
  await expect(page.getByText("Opening thread…")).toBeVisible();
  await page.getByRole("button", { name: "Second conversation", exact: true }).click();
  await expect(page.getByText("Opening thread…")).toHaveCount(0);
  gateway.release();
  const editor = page.getByRole("textbox", { name: "Message Argus" });
  await editor.fill("For the second conversation");
  await editor.press("Enter");
  await expect(page.getByText("Message received")).toBeVisible();
  expect(gateway.calls.some((name) => name.startsWith("argus/"))).toBe(false);
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect.poll(() => gateway.calls.includes("turn/interrupt")).toBe(true);
  expect(gateway.inputs).toEqual([{ threadId: "second", text: "For the second conversation" }]);
  expect(gateway.calls.filter((method) => method === "thread/read")).toHaveLength(1);
});

test("mobile history returns to chat and keeps the composer in view", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 620 });
  await interactiveGateway(page);
  await page.getByRole("button", { name: "History" }).click();
  const history = page.getByRole("dialog", { name: "History" });
  await history.getByRole("button", { name: "Second conversation", exact: true }).click();
  await expect(history).toBeHidden();
  await expect(page.getByText("Second conversation", { exact: true }).last()).toBeVisible();
  const editor = page.getByRole("textbox", { name: "Message Argus" });
  await editor.fill("A long line\n".repeat(50));
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight)).toBe(true);
});

test("failed provisioning exposes the gateway message without sending initialize", async ({ page }) => {
  await mockGateway(page);
  let attempts = 0;
  const sent: string[] = [];
  await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
    attempts++;
    socket.onMessage((wire) => sent.push(String(wire)));
    socket.send(JSON.stringify({ method: "argus/runtime/status", params: { phase: "provisioning" } }));
    socket.send(JSON.stringify({ method: "argus/runtime/error", params: {
      errorClass: "runtime_storage_capacity_unavailable", message: "Runtime storage unavailable",
    } }));
  });
  await page.goto("/workbench");
  await expect(page.getByRole("main").getByText("Runtime storage unavailable").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  expect(sent).toEqual([]);
  expect(attempts).toBe(1);
});

test("workbench leaves a deleting session disconnected without creating another", async ({ page }) => {
  const gateway = await interactiveGateway(page);
  await page.route("**/sessions", (route) => route.fulfill({ json: { ok: true, sessions: [
    { sessionId: "session-a", name: "Deleting runtime", status: "deleting" },
  ] } }));
  await page.goto("/workbench");
  await page.getByText("Deleting containers (1)").click();
  await expect(page.getByText("Deleting runtime", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Session menu for Deleting runtime" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Deleting runtime", exact: true })).toHaveCount(0);
  expect(gateway.calls).toEqual([]);
});

test("a Codex approval belongs to its originating connection and requires an explicit choice", async ({ page }) => {
  await mockGateway(page);
  const replies: unknown[] = [];
  await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
    const send = (frame: unknown) => socket.send(JSON.stringify(frame));
    send({ method: "argus/session", params: { id: "session-a" } });
    socket.onMessage((raw) => {
      const frame = JSON.parse(String(raw));
      if (!frame.method) return void replies.push(frame);
      if (frame.method === "initialize") send({ id: frame.id, result: {} });
      if (frame.method === "thread/list") {
        send({ id: frame.id, result: { data: [] } });
        send({ id: "command-1", method: "item/commandExecution/requestApproval", params: {
          threadId: "thread-1", command: "git status",
        } });
      }
    });
  });
  await page.goto("/workbench");
  const prompt = page.getByRole("alertdialog");
  await expect(prompt).toContainText("git status");
  expect(replies).toEqual([]);
  await prompt.getByRole("button", { name: "Allow once" }).click();
  await expect.poll(() => replies).toEqual([{ id: "command-1", result: { decision: "accept" } }]);
});

test("the workbench checks the app identity, confirms deletion and polls without replay", async ({ page }) => {
  await mockGateway(page);
  const removed: string[] = [];
  let deleting = false;
  await page.route("**/sessions", (route) => route.fulfill({ json: { ok: true, sessions: deleting ? [] : [
    { sessionId: "session-a", name: "Demo session", status: "deployed", containerId: "app-a" },
  ] } }));
  await page.route("**/sessions/session-a?*", (route) => {
    expect(route.request().headers().prefer).toBe("respond-async");
    removed.push(route.request().method() + " " + new URL(route.request().url()).search);
    deleting = true;
    return route.fulfill({ status: 202, json: { ok: true, status: "deleting" } });
  });
  await page.route("**/sessions?deletionsOnly=true", (route) => route.fulfill({ json: { sessions: [] } }));
  await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
    socket.send(JSON.stringify({ method: "argus/session", params: { id: "session-a" } }));
    socket.onMessage((raw) => {
      const { id, method } = JSON.parse(String(raw));
      if (id) socket.send(JSON.stringify({id, result: method === "thread/list" ? { data: [] } : {} }));
    });
  });
  await page.goto("/workbench");
  const menu = page.getByRole("button", { name: "Session menu for Demo session" });
  const confirm = page.getByRole("alertdialog");
  for (const action of ["Cancel", "Delete session"]) {
    await menu.click();
    await page.getByRole("menuitem", { name: "Delete session" }).click();
    await expect(confirm).toContainText("session-a");
    expect(removed).toEqual([]);
    await confirm.getByRole("button", { name: action }).click();
  }
  await expect(page.getByText("Deleting containers (1)")).toBeVisible();
  await expect(page.getByText("No sessions.", { exact: true })).toBeVisible();
  await expect(page.getByText("Session deleted", { exact: true })).toBeVisible({ timeout: 8000 });
  expect(removed).toEqual(["DELETE ?expectedContainerId=app-a"]);
});
