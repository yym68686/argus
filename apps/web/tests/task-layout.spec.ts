import { expect, test } from "@playwright/test";
import { mockGateway, mockWorkbench } from "./gateway";

test("language changes preserve login input and translate errors, titles and registration hints", async ({ page }) => {
  await mockGateway(page, { signedIn: false, registration: true });
  await page.route("**/auth/login", (route) => route.fulfill({ status: 401, json: { detail: "Invalid email or password" } }));
  await page.goto("/dashboard");
  await page.getByLabel("Email or Telegram ID").fill("member@example.test");
  await page.getByLabel("Password", { exact: true }).fill("wrong password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("main").getByRole("alert")).toHaveText("Invalid email or password");
  await page.getByRole("button", { name: "切换到中文" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  await expect(page).toHaveTitle("登录 · Argus");
  await expect(page.getByRole("main").getByRole("alert")).toHaveText("邮箱或密码错误");
  await expect(page.getByLabel("邮箱或 Telegram ID")).toHaveValue("member@example.test");
  await expect(page.getByLabel("密码", { exact: true })).toHaveValue("wrong password");
  await page.getByRole("button", { name: "注册" }).click();
  await expect(page.getByPlaceholder("至少 8 个字符")).toHaveAttribute("minlength", "8");
  await expect(page.getByLabel("邀请码")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "登录 Argus" })).toBeVisible();
});

test("expired access explains why sign-in is necessary", async ({ page }) => {
  await mockGateway(page);
  await page.route("**/auth/me", (route) => route.fulfill({ status: 403, json: { detail: "Forbidden" } }));
  await page.goto("/agents");
  await expect(page.getByRole("main").getByRole("alert")).toHaveText("Your session has expired. Sign in again.");
  await page.getByRole("button", { name: "切换到中文" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toHaveText("会话已过期，请重新登录。");
});

test("the page switcher searches both languages and can close by button", async ({ page }) => {
  await mockGateway(page);
  await page.goto("/agents");
  await page.getByRole("button", { name: "Search pages" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox").fill("用户");
  await expect(dialog.getByRole("option", { name: "Users" })).toBeVisible();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole("button", { name: "切换到中文" }).click();
  await page.keyboard.press("Control+k");
  await dialog.getByRole("combobox").fill("settings");
  await dialog.getByRole("option", { name: "设置" }).press("Enter");
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByRole("heading", { name: "设置", level: 1 })).toBeVisible();
});

test("session filtering merges status aliases and sortable results keep keyboard details accessible", async ({ page }) => {
  await mockGateway(page);
  const sessions = [
    { sessionId: "first", name: "Runtime 10", status: "running", agentId: "agent-a" },
    { sessionId: "second", name: "Runtime 2", status: "deployed", agentId: "agent-a" },
    { sessionId: "third", name: "Spare", status: "failed", agentId: "agent-b" },
  ];
  await page.route("**/sessions", (route) => route.fulfill({ json: { ok: true, sessions } }));
  await page.goto("/my-sessions");
  const table = page.getByRole("table", { name: "Sessions", exact: true });
  await expect(table.getByText("Running", { exact: true })).toHaveCount(2);
  await page.getByRole("button", { name: /Filter by status/ }).click();
  await page.getByRole("menuitemradio", { name: "Running" }).click();
  await expect(table.locator("tbody tr")).toHaveCount(2);
  await table.getByRole("button", { name: "Sort by Session" }).press("Enter");
  const first = table.locator("tbody tr").first();
  await expect(first).toContainText("Runtime 2");
  await expect(table.getByRole("columnheader").first()).toHaveAttribute("aria-sort", "ascending");
  await page.getByRole("searchbox").fill("Runtime 2");
  await page.getByRole("button", { name: "切换到中文" }).click();
  await expect(page.getByRole("button", { name: /按状态筛选.*运行中/ })).toBeVisible();
  await expect(page.getByRole("searchbox")).toHaveValue("Runtime 2");
  const button = page.getByRole("button", { name: "Runtime 2", exact: true });
  await button.press("Enter");
  const details = page.getByRole("dialog", { name: "Runtime 2" });
  await expect(details.getByText("second", { exact: true })).toBeVisible();
  await expect(details.getByText("会话 ID")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(button).toBeFocused();
});

test("usage sorts by numeric token count, filters failures locally and discloses costs and errors", async ({ page }) => {
  await mockGateway(page);
  const events = [9, 122, 13].map((totalTokens, i) => ({
    responseId: "response-" + i, ownerUserId: 42, createdAtMs: Date.now() - i * 60000, totalTokens,
    model: "model-" + i, estimatedCostUsd: 0.1245, status: i === 1 ? "error" : "ok", error: i === 1 ? "Provider timed out" : null,
  }));
  let requests = 0;
  await page.route(/\/admin\/usage\?/, (route) => {
    requests++;
    return route.fulfill({ json: { ok: true, summary: { requestCount: 3, totalTokens: 144, okCount: 2, errorCount: 1 }, events } });
  });
  await page.goto("/usage");
  const table = page.getByRole("table", { name: "Call history" });
  await table.getByRole("button", { name: "Sort by Tokens" }).click();
  await expect(table.locator("tbody tr").first()).toContainText("model-1");
  await page.getByRole("button", { name: /Filter by status/ }).click();
  await page.getByRole("menuitemradio", { name: "Failed" }).click();
  await expect(table.locator("tbody tr")).toHaveCount(1);
  await table.locator("tbody").getByRole("button").press("Enter");
  const details = page.getByRole("dialog", { name: "Call details" });
  await expect(details.getByRole("alert")).toHaveText("Provider timed out");
  await expect(details.getByText("$0.1245")).toBeVisible();
  await details.getByRole("button", { name: "Close" }).click();
  await expect(table.locator("tbody").getByRole("button")).toBeFocused();
  expect(requests).toBe(1);
});

test("sorting the whole user list includes later pages, then filters and opens the requested user", async ({ page }) => {
  await mockGateway(page, { extraUsers: 35, extraUserEmails: { 34: "aaa@example.test" } });
  await page.goto("/users");
  const table = page.getByRole("table", { name: "User directory" });
  await expect(table.getByText("member@example.test")).toBeVisible();
  await expect(table.getByText("aaa@example.test")).toHaveCount(0);
  await table.getByRole("button", { name: "Sort by User", exact: true }).click();
  await expect(table.locator("tbody tr").first()).toContainText("aaa@example.test");
  await table.getByRole("button", { name: "Sort by 24h tokens" }).click();
  await expect(table.locator("tbody tr").first()).toContainText("member@example.test");
  await page.getByRole("button", { name: /Filter by status/ }).click();
  await page.getByRole("menuitemradio", { name: "Banned" }).click();
  await expect(page.getByText("No matching users")).toBeVisible();
  await page.getByRole("button", { name: /Filter by status/ }).click();
  await page.getByRole("menuitemradio", { name: "All statuses" }).click();
  await table.getByRole("button", { name: "member@example.test", exact: true }).press("Enter");
  await expect(page.getByRole("dialog")).toContainText("member@example.test");
});

test("Workbench translates the composer in place and finds a loaded thread in a collapsed session", async ({ page }) => {
  await mockGateway(page);
  const calls = await mockWorkbench(page);
  await page.goto("/workbench");
  const thread = page.getByRole("button", { name: "Demo thread", exact: true });
  await expect(thread).toBeVisible();
  await page.getByRole("button", { name: "Demo session", exact: true }).click();
  await expect(thread).toBeHidden();
  const before = [...calls];
  await page.getByLabel("Message Argus").fill("Draft that must survive");
  await page.getByLabel("Filter sessions").fill("thread");
  await expect(thread).toBeVisible();
  await page.getByRole("button", { name: "切换到中文" }).click();
  await expect(page.getByLabel("给 Argus 发消息")).toHaveValue("Draft that must survive");
  await expect(page.getByLabel("筛选会话")).toHaveValue("thread");
  await expect(thread).toBeVisible();
  expect(calls).toEqual(before);
});

test("a created API key is displayed once, can be copied and is not restored after dismissal", async ({ page }) => {
  await mockGateway(page);
  const token = "test-issued-once";
  const entry = { keyId: "key-new", name: "Workbench integration", active: true, tokenPreview: "test…" };
  let submitted = null;
  await page.route("**/me/developer-keys", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    submitted = route.request().postDataJSON();
    return route.fulfill({ json: { ok: true, userId: 42, issuedKey: { ...entry, token }, keys: [entry], counts: { apiKeys: 1 }, limits: {} } });
  });
  await page.goto("/api-keys");
  await page.getByRole("button", { name: "Create key" }).click();
  const dialog = page.getByRole("dialog", { name: "Create key" });
  await dialog.getByLabel("Key name").fill(entry.name);
  await dialog.getByRole("button", { name: "Create key" }).click();
  const issued = page.getByRole("region", { name: "New Argus API key" });
  await expect(issued).toContainText(token);
  expect(submitted).toEqual({ name: entry.name });
  await issued.getByRole("button", { name: "Copy" }).click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem("test.clipboard"))).toBe(token);
  await issued.getByRole("button", { name: "Dismiss new API key" }).click();
  await expect(page.getByText(token)).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("button", { name: "Create key" })).toBeVisible();
  await expect(issued).toHaveCount(0);
});

test("pending rows keep table structure, failed requests show unavailable totals and refresh recovers", async ({ page }) => {
  await mockGateway(page);
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/sessions", async (route) => {
    await wait;
    await route.fulfill({ status: 503, json: { detail: "Service Unavailable" } });
  }, { times: 1 });
  await page.goto("/my-sessions");
  const table = page.getByRole("table", { name: "Sessions", exact: true });
  await expect(table.getByRole("columnheader", { name: "Sort by Session", exact: true })).toBeVisible();
  await expect(table.locator("tbody tr[aria-hidden=true]")).toHaveCount(4);
  const start = await table.boundingBox();
  release();
  await expect(page.getByText("Session list unavailable")).toBeVisible();
  await expect(page.getByText("No sessions", { exact: true })).toHaveCount(0);
  await expect(page.locator("main dd")).toHaveText(["—", "—", "—", "—"]);
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(table.getByRole("button", { name: "Demo session", exact: true })).toBeVisible();
  const ready = await table.boundingBox();
  expect(Math.abs(ready!.y - start!.y)).toBeLessThan(8);
  await expect(page.getByText("Session list unavailable")).toHaveCount(0);
});

test("provider failure does not hide API keys, and the next refresh restores providers", async ({ page }) => {
  await mockGateway(page);
  await page.route("**/me/channels", (route) => route.fulfill({ status: 503, json: { detail: "Service Unavailable" } }), { times: 1 });
  await page.goto("/api-keys");
  await expect(page.getByRole("button", { name: "Demo key", exact: true })).toBeVisible();
  await expect(page.getByText("Provider list unavailable")).toBeVisible();
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByText("No providers")).toBeVisible();
});

test("Workbench retries discovery before reconnecting an existing session", async ({ page }) => {
  await mockGateway(page);
  const calls = await mockWorkbench(page);
  await page.route("**/sessions", (route) => route.fulfill({ status: 503, json: { detail: "Service Unavailable" } }), { times: 1 });
  await page.goto("/workbench");
  const retry = page.getByRole("region", { name: "Conversation", exact: true }).getByRole("button", { name: "Retry" });
  await expect(retry).toBeVisible();
  expect(calls).toEqual([]);
  await retry.click();
  await expect(page.getByRole("button", { name: "Demo thread", exact: true })).toBeVisible();
  expect(calls.filter((value) => value === "initialize")).toHaveLength(1);
  expect(calls).not.toContain("thread/start");
});

test("row actions retry and activate the chosen agent without opening a dialog", async ({ page }) => {
  await mockGateway(page);
  const main = { agentId: "main", shortName: "My main", isDefault: true, isOwner: true, provisioningState: "ready" };
  const second = { agentId: "second", shortName: "Alternate", isOwner: true, provisioningState: "failed" };
  let currentAgentId = main.agentId;
  const requests: string[] = [];
  await page.route(/\/me\/agents(?:\?.*|\/second\/(retry|use))?$/, (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === "POST") {
      requests.push(path);
      if (path.endsWith("retry")) second.provisioningState = "ready";
      if (path.endsWith("use")) currentAgentId = second.agentId;
    }
    return route.fulfill({ json: { ok: true, agents: [main, second], agent: second, currentAgentId, limits: {}, counts: { agents: 2, sessions: 1 } } });
  });
  await page.goto("/agents");
  const row = page.getByRole("row").filter({ hasText: "Alternate" });
  await row.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(row.getByText("Ready", { exact: true })).toBeVisible();
  await row.getByRole("button", { name: "Use", exact: true }).click();
  await expect(row.getByText("Current", { exact: true })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(requests).toEqual(["/me/agents/second/retry", "/me/agents/second/use"]);
});

test("narrow tables keep actions and whole status labels visible, with detail access by touch", async ({ browser, baseURL }) => {
  const page = await browser.newPage({ baseURL, hasTouch: true, viewport: { width: 320, height: 700 }, locale: "en", reducedMotion: "reduce" });
  try {
    await mockGateway(page);
    for (const [url, name] of [["agents", "Demo agent"], ["my-sessions", "Demo session"], ["api-keys", "Demo key"], ["nodes", "Demo node"]]) {
      await page.goto("/" + url);
      const button = page.getByRole("button", { name, exact: true });
      await expect(button).toBeVisible();
      expect(await page.locator(".table-scroll").evaluateAll((tables) => tables.every((el) => el.scrollWidth <= el.clientWidth + 1)), url).toBe(true);
      await button.tap();
      const dialog = page.getByRole("dialog", { name });
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "Close", exact: true }).tap();
      await expect(dialog).toBeHidden();
    }
  } finally {
    await page.close();
  }
});

test("the static first paint uses an account skeleton before application scripts load", async ({ page }) => {
  await mockGateway(page);
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => { resume = resolve; });
  await page.route(/\/_next\/static\/.*\.js(?:\?.*)?$/, async (route) => {
    await paused;
    await route.continue();
  });
  await page.goto("/agents", { waitUntil: "commit" });
  try {
    await expect(page.locator('[data-initial-shell="account"] .summary-strip')).toBeVisible();
    await expect(page.locator('[data-initial-shell="guest"]')).toBeHidden();
    await expect(page.getByText("Demo agent")).toHaveCount(0);
  } finally {
    resume();
  }
  await expect(page.getByRole("heading", { name: "Agents", level: 1 })).toBeVisible();
  await expect(page.locator("[data-initial-shell]")).toHaveCount(0);
});
