import { expect, test, type Page } from "@playwright/test";
import { mockGateway, mockWorkbench } from "./gateway";

async function setup(page: Page, admin = true) {
  const { unknown, requests } = await mockGateway(page, { admin });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const usage = {
    requestCount: 4,
    okCount: 4,
    errorCount: 0,
    inputTokens: 15,
    outputTokens: 5,
    totalTokens: 20,
    reasoningTokens: 3,
    estimatedCostUsd: 0.01,
  };
  const user = {
    userId: 45,
    email: "abc@example.org",
    usage24h: usage,
    gatewayAccess: "inherit",
    sessionCount: 1,
    developerApiKeyCount: 0,
  };
  await page.route(/^https?:\/\/[^/]+\/(?:admin\/|me\/|healthz|readyz)/, async (route) => {
    const req = route.request(),
      path = new URL(req.url()).pathname;
    requests.push({ path, method: req.method(), body: req.postDataJSON() });
    const reply = (obj: object) => route.fulfill({ json: { ok: true, ...obj } });
    switch (path) {
      case "/admin/users":
        return reply({ users: [user] });
      case "/admin/usage":
      case "/me/usage":
        return reply({ summary: usage, events: [] });
      case "/admin/overview":
        return reply({ totals: { userCount: 1, channelCount: 2, sessionCount: 1 }, usage24h: usage });
      case "/admin/sessions":
        return reply({
          sessions: [
            {
              name: "Demo session",
              sessionId: "session-a",
              containerId: "app-a",
              ownerUserId: 45,
              status: "deployed",
              provider: "fugue",
            },
          ],
        });
      case "/admin/settings/gateway-api-access":
        return reply({
          gatewayOpenaiConfigured: true,
          gatewayOpenaiBaseUrl: "https://example.org/v1",
          gatewayOpenaiApiKeySource: "env",
          gatewayOpenaiBaseUrlSource: "env",
          gatewayOpenaiDefaultSource: "env",
          allowOverrideCount: 0,
          denyOverrideCount: 0,
        });
      case "/admin/settings/telegram-bot-token":
        return reply({ configured: true, source: "env", tokenMasked: "***" });
      case "/me/telegram-link":
        return reply(
          req.method() === "POST"
            ? { command: "/start fixture-code", username: "test_bot", expiresAtMs: Date.now() + 600000 }
            : { linked: false },
        );
      case "/me/channels":
        return reply({ channels: [] });
      case "/me/developer-keys":
        return reply({ keys: [] });
      case "/healthz":
      case "/readyz":
      case "/admin/users/45/limits":
        return reply({});
      default:
        unknown.push(path);
        return route.abort();
    }
  });
  return { errors, unknown, requests };
}

test("user totals mark partial measurements and remain available on mobile and in account details", async ({ page }) => {
  await setup(page);
  await page.route("**/admin/users", route => route.fulfill({ json: { users: [
    { userId: 45, email: "partial@example.org", sessionCount: 3, usage24h: { totalTokens: 0 },
      resourceUsage: { diskBytes: 2 ** 30, cpuMillicores: 450, memoryBytes: 1024 ** 2 },
      resourceSamples: { cpuMillicores: 2, memoryBytes: 2 } },
    { userId: 46, email: "full@example.org", sessionCount: 1, usage24h: { totalTokens: 0 },
      resourceUsage: { diskBytes: 500 * 1024 ** 2, cpuMillicores: 600, memoryBytes: 0 } },
  ] } }));
  await page.goto("/users");
  const row = page.getByRole("row").filter({ hasText: "partial@example.org" });
  await expect(row.getByRole("cell", { name: "1 GiB", exact: true })).toBeVisible();
  await expect(row.getByRole("cell", { name: "450 mCPU (2/3)" })).toBeVisible();
  await page.getByRole("button", { name: "Sort by CPU" }).click();
  await expect(page.locator("tbody tr").first()).toContainText("full@example.org");
  await page.setViewportSize({ width: 360, height: 745 });
  await expect(row.getByText("Memory 1 MiB (2/3)", { exact: true })).toBeVisible();
  await expect(row.getByRole("button", { name: "Manage" })).toBeInViewport({ ratio: 1 });
  await row.getByRole("button", { name: "Manage" }).click();
  const details = page.getByRole("dialog");
  await expect(details).toContainText("450 mCPU (2/3)");
  await expect(details).toContainText("Partial totals");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});

test("the user list distinguishes zero sessions from unavailable inventory across refreshes", async ({ page }) => {
  await setup(page);
  let sessionCount: number | null = 13;
  await page.route("**/admin/users", (route) => route.fulfill({ json: { ok: true, users: [
    { userId: 45, email: "past@example.org", sessionCount, usage24h: { totalTokens: 0 }, developerApiKeyCount: 0 },
  ] } }));
  await page.goto("/users");
  const total = page.locator("dl div").filter({ has: page.locator("dt", { hasText: "Sessions" }) }).locator("dd");
  const row = page.getByRole("row").filter({ hasText: "past@example.org" });
  await expect(total).toHaveText("13");
  for (const count of [null, 0]) {
    sessionCount = count;
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    const expected = count == null ? "Unavailable" : "0";
    await expect(total).toHaveText(expected);
    await expect(row.getByRole("cell").nth(2)).toHaveText(expected);
    await row.getByRole("button", { name: "Manage" }).click();
    await expect(page.getByRole("dialog")).toContainText("Sessions" + expected);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }
});

test("admin navigation, user limits, Telegram linking and workspace selection", async ({ page }) => {
  const { errors, unknown, requests } = await setup(page);
  const rpc = await mockWorkbench(page);
  await page.goto("/dashboard");
  await page.getByRole("button", { name: "Link Telegram" }).click();
  await expect(page.getByText("/start fixture-code")).toBeVisible();
  await expect(page.getByRole("link", { name: "Open @test_bot in Telegram" })).toHaveAttribute(
    "href",
    "https://t.me/test_bot?start=fixture-code",
  );
  await page.getByRole("button", { name: "Admin", exact: true }).click();
  await page.getByRole("menuitem", { name: "Users" }).click();
  await page.getByRole("button", { name: "Manage" }).click();
  await page.getByLabel("Session limit").fill("6");
  await page.getByRole("button", { name: "Save limit" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(requests.some((r) => r.path === "/admin/users/45/limits" && r.method === "PATCH")).toBeTruthy();
  await page.goto("/my-sessions");
  await page.getByRole("link", { name: "Open", exact: true }).click();
  await expect(page).toHaveURL(/workbench\?session=session-a/);
  await expect.poll(() => rpc.includes("thread/list")).toBe(true);
  expect(unknown).toEqual([]);
  expect(errors).toEqual([]);
});
test("fleet sorts measured resource use, distinguishes missing samples and refreshes", async ({ page }) => {
  const { errors } = await setup(page);
  const samples = [
    { diskBytes: 900 * 1024 ** 2, cpuMillicores: 0, memoryBytes: 1536 * 1024 ** 2 },
    { diskBytes: 3 * 1024 ** 3, cpuMillicores: 125, memoryBytes: 0 },
    undefined,
  ];
  await page.route("**/admin/sessions", route => route.fulfill({ json: { sessions: samples.map((resourceUsage, i) => ({
    sessionId: "s" + i, name: "Workspace " + i, ownerUserId: 45, provider: "fugue",
    status: resourceUsage ? "deployed" : "disabled", resourceUsage,
  })) } }));
  await page.goto("/session-fleet");
  const rows = page.locator("main tbody tr");
  await expect(rows.first().getByRole("cell", { name: "0 mCPU", exact: true })).toBeVisible();
  await expect(rows.first().getByRole("cell", { name: "1.5 GiB", exact: true })).toBeVisible();
  await expect(rows.last().getByTitle("No measurement")).toHaveCount(3);
  for (const [key, index] of [["Disk", 1], ["CPU", 1], ["Memory", 0]] as const) {
    const button = page.getByRole("button", { name: "Sort by " + key });
    await button.focus();
    await page.keyboard.press("Enter");
    await expect(rows.first()).toContainText("Workspace " + index);
    await button.click();
    await expect(rows.last()).toContainText("Workspace 2");
  }
  samples[1]!.cpuMillicores = 250;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(rows.first().getByRole("cell", { name: "250 mCPU", exact: true })).toBeVisible();
  await page.goto("/my-sessions");
  await expect(page.getByRole("link", { name: "Open", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sort by CPU" })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("narrow fleet shows resource readings below the session and in details", async ({ page }) => {
  await setup(page);
  await page.setViewportSize({ width: 360, height: 740 });
  await page.addInitScript(() => {
    localStorage.setItem("argus-language", "zh-CN");
    localStorage.setItem("argus-theme", "light");
  });
  await page.route("**/admin/sessions", route => route.fulfill({ json: { sessions: [
    { sessionId: "s0", name: "Workspace", status: "deployed", provider: "fugue", ownerUserId: 45,
      resourceUsage: { diskBytes: 2 ** 30, cpuMillicores: 5, memoryBytes: 20 * 1024 ** 2 } },
  ] } }));
  await page.goto("/session-fleet");
  const row = page.locator("main tbody tr").first();
  for (const text of ["磁盘 1 GiB", "CPU 5 mCPU", "内存 20 MiB"]) {
    await expect(row.getByText(text, { exact: true })).toBeVisible();
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  const open = row.getByRole("button", { name: "Workspace", exact: true });
  await open.click();
  await expect(page.getByRole("dialog")).toContainText("20 MiB");
  await page.keyboard.press("Escape");
  await expect(open).toBeFocused();
});

test("fleet waits for confirmation and allows retry when container deletion fails", async ({ page }) => {
  await setup(page);
  const target = { name: "Old machine", sessionId: "old", containerId: "app-old", status: "deployed", ownerUserId: 45 };
  const other = { name: "Other machine", sessionId: "keep", containerId: "app-keep", status: "deployed" };
  let requests = 0;
  let polls = 0;
  await page.route("**/admin/sessions", (route) => route.fulfill({ json: { sessions: [target, other] } }));
  await page.route("**/admin/sessions/old?*", async (route) => {
    expect(route.request().method()).toBe("DELETE");
    expect(route.request().headers().prefer).toBe("respond-async");
    expect(new URL(route.request().url()).searchParams.get("expectedContainerId")).toBe("app-old");
    requests++;
    return route.fulfill({ status: 202, json: { ok: true, sessionId: "old", status: "deleting" } });
  });
  await page.route("**/admin/sessions?deletionsOnly=true", (route) => {
    expect(route.request().method()).toBe("GET");
    polls++;
    return route.fulfill({ json: { sessions: [{ ...target, status: polls === 1 ? "deleting" : "delete_failed" }] } });
  });
  await page.goto("/session-fleet");
  const table = page.getByRole("table", { name: "Sessions" });
  await table.getByRole("button", { name: "Delete Old machine" }).click();
  await expect(page.getByRole("alertdialog")).toContainText("Argus will not save a copy of the workspace.");
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete session" }).click();
  const cleanup = page.getByText("Deleting containers (1)");
  await expect(cleanup).toBeVisible();
  await expect(table.getByText("Old machine")).toHaveCount(0);
  await expect(table.getByRole("button", { name: "Delete Other machine" })).toBeEnabled();
  await expect(page.getByText("Session deleted", { exact: true })).toHaveCount(0);
  await cleanup.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("These sessions are offline while Fugue removes their containers.")).toBeVisible();
  await expect(table.getByRole("button", { name: "Retry deletion of Old machine" })).toBeEnabled({ timeout: 7000 });
  await expect(table.getByText("Other machine")).toBeVisible();
  await expect(cleanup).toHaveCount(0);
  await expect(page.getByText("Session deleted", { exact: true })).toHaveCount(0);
  expect(requests).toBe(1);
});

test("fleet rechecks an unowned runtime after both the delete and first read lose connection", async ({ page }) => {
  await setup(page);
  const target = { sessionId: "warm", name: "argus-session-warm", containerId: "app-warm", ownerUserId: null, status: "deployed" };
  let deletes = 0;
  let checks = 0;
  await page.route("**/admin/sessions", (route) => {
    if (deletes && ++checks === 1) return route.abort("connectionrefused");
    return route.fulfill({ json: { sessions: [target] } });
  });
  await page.route("**/admin/sessions/warm?*", (route) => {
    expect(route.request().method()).toBe("DELETE");
    expect(new URL(route.request().url()).searchParams.get("expectedContainerId")).toBe(target.containerId);
    deletes++;
    return route.abort("connectionrefused");
  });
  await page.goto("/session-fleet");
  const button = page.getByRole("button", { name: "Delete argus-session-warm" });
  await button.click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete session" }).click();
  await expect(page.getByText("The session is still listed with no deletion in progress. You can retry.")).toBeVisible();
  await expect(button).toBeEnabled();
  await expect(page.getByText("Session deleted", { exact: true })).toHaveCount(0);
  expect(checks).toBe(2);
  expect(deletes).toBe(1);
});

test("a lost acceptance response resumes personal deletion tracking without replay", async ({ page }) => {
  await setup(page, false);
  const target = { sessionId: "old", name: "Old runtime", containerId: "app-old" };
  let deletes = 0;
  let polls = 0;
  await page.route("**/sessions", (route) => route.fulfill({ json: {
    sessions: [{ ...target, status: deletes ? "deleting" : "deployed" }],
  } }));
  await page.route("**/sessions/old?*", (route) => {
    deletes++;
    return route.fulfill({ status: 502, body: "upstream unavailable" });
  });
  await page.route("**/sessions?deletionsOnly=true", (route) => {
    polls++;
    return route.fulfill({ json: { sessions: [] } });
  });
  await page.goto("/my-sessions");
  await page.getByRole("button", { name: "Delete Old runtime" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete session" }).click();
  await expect(page.getByText("Session deleted", { exact: true })).toBeVisible();
  await expect(page.getByText("Old runtime")).toHaveCount(0);
  expect(polls).toBe(1);
  expect(deletes).toBe(1);
});

test("an ambiguous delete never removes a replacement with the same session ID", async ({ page }) => {
  await setup(page);
  let deletes = 0;
  await page.route("**/admin/sessions", (route) => route.fulfill({ json: { sessions: [
    { sessionId: "same", name: deletes ? "New runtime" : "Old runtime", containerId: deletes ? "new" : "old", status: "deployed" },
  ] } }));
  await page.route("**/admin/sessions/same?*", (route) => {
    deletes++;
    return route.fulfill({ status: 504, json: { detail: "upstream unavailable" } });
  });
  await page.goto("/session-fleet");
  await page.getByRole("button", { name: "Delete Old runtime" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete session" }).click();
  await expect(page.getByRole("button", { name: "Delete New runtime" })).toBeEnabled();
  await expect(page.getByText("Session deleted", { exact: true })).toHaveCount(0);
  expect(deletes).toBe(1);
});

test("a sustained outage leaves the last known fleet intact and releases the controls", async ({ page }) => {
  await setup(page);
  let deletes = 0;
  let checks = 0;
  await page.route("**/admin/sessions", (route) => {
    if (!deletes) return route.fallback();
    checks++;
    return route.abort("connectionrefused");
  });
  await page.route("**/admin/sessions/session-a?*", (route) => {
    deletes++;
    return route.abort("connectionrefused");
  });
  await page.goto("/session-fleet");
  const button = page.getByRole("button", { name: "Delete Demo session" });
  await button.click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete session" }).click();
  await expect(page.getByText("Cannot reach the gateway to confirm deletion. Refresh when connected.")).toBeVisible({ timeout: 14000 });
  await expect(button).toBeEnabled();
  await expect(page.getByText("Session deleted", { exact: true })).toHaveCount(0);
  expect(checks).toBe(4);
  expect(deletes).toBe(1);
});

test("an unconfirmed delete stays in the personal list and a reload restores pending cleanup", async ({ page }) => {
  await setup(page, false);
  await page.setViewportSize({ width: 360, height: 780 });
  await page.emulateMedia({ colorScheme: "dark" });
  let requests = 0;
  let accepted = false;
  const name = "workspace-with-a-long-name-and-no-breaks-0123456789";
  await page.route("**/sessions", (route) => route.fulfill({ json: { sessions: [
    { sessionId: "same", name, containerId: "original", status: accepted ? "deleting" : "deployed", archivedFileCount: 283 },
  ] } }));
  await page.route("**/sessions/same?*", (route) => {
    requests++;
    return route.fulfill({ status: 409, json: { detail: "Refresh before deleting." } });
  });
  await page.goto("/my-sessions");
  const button = page.getByRole("button", { name: "Delete " + name });
  await button.click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete session" }).click();
  await expect(page.getByText("Refresh before deleting.")).toBeVisible();
  await expect(button).toBeEnabled();
  await expect(page.getByText("Deleting containers (1)")).toHaveCount(0);
  accepted = true;
  await page.reload();
  await page.getByText("Deleting containers (1)").click();
  await expect(page.getByText("These sessions are offline while Fugue removes their containers.")).toBeVisible();
  await expect(page.getByText(/files archived/)).toHaveCount(0);
  await expect(button).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  expect(requests).toBe(1);
});

test("member cannot visit or request administration data", async ({ page }) => {
  const { requests } = await setup(page, false);
  await page.goto("/users");
  await expect(page).toHaveURL(/dashboard$/);
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Admin", exact: true })).toHaveCount(0);
  expect(requests.filter((r) => r.path.startsWith("/admin/"))).toEqual([]);
});
test("restored console fits narrow dark screens and the command palette works", async ({ page }) => {
  const { errors, unknown } = await setup(page);
  await page.setViewportSize({ width: 360, height: 780 });
  await page.emulateMedia({ colorScheme: "dark" });
  for (const name of ["dashboard", "usage", "session-fleet", "settings", "api-keys", "users", "my-sessions"]) {
    await page.goto("/" + name);
    await expect(page.locator("main h1")).toBeVisible();
    await expect(page.locator("main").getByRole("alert")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), name).toBeLessThanOrEqual(360);
  }
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("combobox")).toBeVisible();
  await page.keyboard.press("Escape");
  expect(errors).toEqual([]);
  expect(unknown).toEqual([]);
});

test("0-0 consent returns to API settings once, with no key in the browser", async ({ page }) => {
  await setup(page, false);
  const state = "s".repeat(43);
  const code = "c".repeat(43);
  let connected = false;
  const callbacks: unknown[] = [];
  const origin = "http://127.0.0.1:3235";
  const issuer = new URL("https://0-0.pro/oauth/authorize");
  issuer.searchParams.set("client_id", "argus");
  issuer.searchParams.set("redirect_uri", "https://argus.fugue.pro/api-keys");
  issuer.searchParams.set("state", state);
  await page.route("**/me/channels", route => route.fulfill({ json: {
    channels: [{ channelId: "0-0.pro", name: "0-0.pro", ready: connected, selected: connected, oauthConnected: connected }],
    currentChannelId: connected ? "0-0.pro" : "gateway",
  }}));
  await page.route("**/me/zerozero/start", route => route.fulfill({ json: { url: issuer.href } }));
  await page.route("https://0-0.pro/oauth/authorize**", route => route.fulfill({
    contentType: "text/html", body: '<a href="' + origin + '/api-keys#state=' + state + '&amp;code=' + code + '">Approve</a>',
  }));
  await page.route("**/me/zerozero/complete", async route => {
    callbacks.push(route.request().postDataJSON());
    connected = true;
    await route.fulfill({ json: { connected } });
  });
  await page.setViewportSize({width: 390, height: 844});
  await page.goto("/api-keys#telegramAccount=42");
  await page.getByRole("button", {name: "Sign in with 0-0"}).click();
  await page.getByRole("link", {name: "Approve"}).click();
  await expect(page.getByRole("button", {name: "Reconnect 0-0"})).toBeVisible();
  expect(page.url()).toBe(origin + "/api-keys");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.reload();
  await expect(page.getByRole("button", {name: "Reconnect 0-0"})).toBeVisible();
  expect(callbacks).toEqual([{ state, code }]);
});

test("Telegram account mismatch and declined consent keep the current provider", async ({ page }) => {
  await setup(page, false);
  await page.route("**/me/channels", route => route.fulfill({ json: {
    channels: [{ channelId: "0-0.pro", name: "0-0.pro", ready: false }], currentChannelId: "gateway",
  }}));
  await page.route("**/me/zerozero/complete", route => route.fulfill({json: {cancelled: true}}));
  await page.goto("/api-keys#telegramAccount=41");
  await expect(page.getByText(/different Argus account/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in with 0-0" })).toHaveCount(0);
  await page.goto("/dashboard");
  await page.goto("/api-keys#state=fixture&error=access_denied");
  await expect(page.getByText(/Authorization cancelled/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in with 0-0" })).toBeEnabled();
  expect(new URL(page.url()).hash).toBe("");
});

test("admin API settings manage only the selected user's channels, masking keys and retaining focus", async ({ page }) => {
  const { errors, unknown, requests } = await setup(page);
  const path = "/admin/users/45/channels";
  const writes: { url: string; method: string; body: unknown }[] = [];
  let current = "gateway";
  let name = "research";
  let baseUrl = "https://example.org/v1";
  let present = false;
  let hasKey = false;
  await page.route("**/admin/users/45/channels**", async (route) => {
    const req = route.request();
    const url = new URL(req.url()).pathname;
    const method = req.method();
    const body = req.postDataJSON();
    if (method !== "GET") writes.push({ url, method, body });
    if (url === path && method === "POST") present = hasKey = true;
    if (url === path + "/c1" && method === "PATCH") {
      name = body.name ?? name;
      baseUrl = body.baseUrl ?? baseUrl;
    }
    if (url === path + "/c1/select") current = "c1";
    if (url === path + "/c1/key" && method === "DELETE") { hasKey = false; current = "gateway"; }
    if (url === path + "/c1" && method === "DELETE") present = false;
    const channels = [
      { channelId: "gateway", name: "gateway", kind: "builtin", ready: true, baseUrl: "https://gateway.example.org/v1" },
      { channelId: "0-0.pro", name: "0-0.pro", kind: "builtin", ready: false },
      ...(present ? [{ channelId: "c1", name, kind: "custom", ready: hasKey, hasApiKey: hasKey,
        apiKeyMasked: hasKey ? "work***test" : null, baseUrl, canSetKey: true, canDelete: true, canClearKey: hasKey }] : []),
    ].map(c => ({ ...c, selected: current === c.channelId }));
    await route.fulfill({ json: { ok: true, userId: 45, currentChannelId: current, channels,
      createdChannelId: method === "POST" && url === path ? "c1" : undefined } });
  });
  await page.goto("/users");
  const open = page.getByRole("button", { name: "Manage" });
  await open.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("tab", { name: "Account" }).focus();
  await page.keyboard.press("ArrowRight");
  const choose = dialog.getByRole("combobox", { name: "Channel" });
  await expect(choose).toHaveValue("gateway");
  await expect(dialog.getByText(/gateway is shared/)).toBeVisible();
  await choose.selectOption("0-0.pro");
  await expect(dialog.getByText(/0-0 login/)).toBeVisible();
  const key = dialog.getByLabel("API key", { exact: true });
  await expect(key).toHaveCount(0);
  await dialog.getByRole("button", { name: "New channel" }).click();
  await dialog.getByLabel("Channel name").fill(name);
  await dialog.getByLabel("Base URL").fill(baseUrl);
  await expect(key).toHaveAttribute("type", "password");
  await key.fill("work-old-test");
  await dialog.getByRole("button", { name: "Create channel" }).click();
  await expect(choose).toHaveValue("c1");
  await expect(key).toHaveValue("");
  await expect(dialog).toContainText("work***test");
  await dialog.getByRole("button", { name: "Set default" }).click();
  await expect(dialog.getByText("Default", { exact: true })).toBeVisible();
  await dialog.getByLabel("Base URL").fill("https://other.example.org/v1");
  const save = dialog.getByRole("button", { name: "Save changes" });
  await expect(save).toBeDisabled();
  await key.fill("work-new-test");
  await save.click();
  await expect(save).toBeDisabled();
  await expect(key).toHaveValue("");
  expect(writes[2]).toEqual({ url: path + "/c1", method: "PATCH",
    body: { apiKey: "work-new-test", baseUrl: "https://other.example.org/v1", expectedBaseUrl: "https://example.org/v1" } });
  await dialog.getByLabel("Channel name").fill("science");
  await save.click();
  await expect(choose.locator("option:checked")).toContainText("science");
  expect(writes[3].body).toEqual({ name: "science", expectedBaseUrl: "https://other.example.org/v1" });
  await key.fill("unsaved-draft");
  await choose.selectOption("gateway");
  await choose.selectOption("c1");
  await expect(key).toHaveValue("");
  await dialog.getByRole("button", { name: "Remove Key" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove Key" }).click();
  await expect(dialog.getByText("Needs key")).toBeVisible();
  await dialog.getByRole("button", { name: "Delete channel" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
  expect(writes).toHaveLength(5);
  await dialog.getByRole("button", { name: "Delete channel" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(choose).toHaveValue("gateway");
  await page.keyboard.press("Escape");
  await expect(open).toBeFocused();
  expect(requests.some((r) => r.path === "/me/channels")).toBe(false);
  expect(unknown).toEqual([]);
  expect(errors).toEqual([]);
});

test("admin API settings handle loading errors and keep drafts isolated on narrow screens", async ({ page }) => {
  await setup(page);
  await page.setViewportSize({ width: 360, height: 740 });
  await page.addInitScript(() => {
    localStorage.setItem("argus-language", "zh-CN");
    localStorage.setItem("argus-theme", "light");
  });
  await page.route("**/admin/users", route => route.fulfill({ json: { users: [45, 46].map(userId => ({
    userId, email: "person" + userId + "@example.org", sessionCount: 1, gatewayAccess: "inherit",
    developerApiKeyCount: 0, usage24h: { totalTokens: 0 },
  })) } }));
  let attempts = 0;
  await page.route("**/admin/users/*/channels", route => {
    if (!attempts++) return route.fulfill({ status: 503, json: { detail: "Provider list unavailable" } });
    const userId = Number(new URL(route.request().url()).pathname.split("/")[3]);
    return route.fulfill({ json: { userId, currentChannelId: "id", channels: [
      { channelId: "id", kind: "custom", name: "channel-" + userId, baseUrl: "https://example.org/v1",
        ready: true, selected: true, hasApiKey: true, apiKeyMasked: "test***mask", canDelete: true, canClearKey: true },
    ] } });
  });
  await page.goto("/users");
  const dialog = page.getByRole("dialog");
  for (const id of [45, 46]) {
    await page.getByText("person" + id + "@example.org").first().click();
    await dialog.getByRole("tab", { name: "API 设置" }).click();
    if (id === 45) await dialog.getByRole("button", { name: "重试" }).click();
    await expect(dialog.getByLabel("渠道名称")).toHaveValue("channel-" + id);
    const key = dialog.getByLabel("API 密钥", { exact: true });
    await expect(key).toHaveValue("");
    const body = dialog.locator(".dialog-body");
    expect(await body.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy();
    await key.fill("draft");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  }
});

test("platform overview always shows all sessions independently of usage filters", async ({ page }) => {
  const { errors } = await setup(page);
  let available = true;
  await page.route("**/admin/users", route => route.fulfill({ json: {
    users: [{userId: 45, email: "one@example.org", usage24h: { totalTokens: 1 }}],
    sessionTotals: available ? { sessionCount: 14, resourceUsage: { cpuMillicores: 0, memoryBytes: 1024 ** 3, diskBytes: 9 * 1024 ** 3 },
      resourceSamples: { cpuMillicores: 13 } } : null,
  } }));
  await page.goto("/usage");
  const stats = page.getByRole("region", { name: "Current session resources" });
  await expect(page.getByRole("heading", { name: "Platform overview", exact: true })).toBeVisible();
  await expect(stats).toContainText("0 mCPU");
  await expect(stats).toContainText("Measured 13 of 14 sessions");
  await expect(stats).toContainText("9 GiB");
  await page.getByRole("button", { name: /one@example.org/ }).click();
  await expect(page.getByRole("button", {name:"All users"})).toBeVisible();
  await expect(stats).toContainText("Measured 13 of 14 sessions");
  await expect(stats).toContainText("1 GiB");
  available = false;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(stats).toContainText("No measurement");
  await expect(stats).not.toContainText("0 mCPU");
  await expect(page.getByRole("heading", { name: "Recent calls" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("admin can import, reorder, choose a default, retry and clear model priorities", async ({ page }) => {
  const { errors } = await setup(page);
  let saved: { order: string[]; defaultModel: string | null } = { order: ["first"], defaultModel: null };
  let tries = 0;
  await page.route("**/admin/overview", route => route.fulfill({ json: {
    ok: true, totals: { userCount: 1, sessionCount: 1 }, usage24h: { totalTokens: 0 },
    modelSettings: saved, modelSources: [{ id: "123456789abc", name: "Demo" }],
  } }));
  await page.route("**/admin/settings/models*", route => {
    const request = route.request();
    if (request.method() === "GET") {
      expect(new URL(request.url()).searchParams.get("sessionId")).toBe("123456789abc");
      return route.fulfill({ json: { models: ["first", "second", "third"] } });
    }
    if (!tries++) return route.fulfill({ status: 503, json: { detail: "Unavailable" } });
    saved = request.postDataJSON();
    return route.fulfill({ json: saved });
  });
  await page.goto("/settings");
  const button = (name: string) => page.getByRole("button", {name, exact: true});
  await button("Import models").click();
  await button("Move third to top").focus();
  await page.keyboard.press("Enter");
  await button("Move first down").click();
  await page.getByLabel("Model ID").fill("vendor/four");
  await button("Add model").click();
  await page.getByRole("combobox", { name: "Global default model" }).selectOption("third");
  await button("Save model settings").click();
  await expect(page.getByText(/Could not save model settings/)).toBeVisible();
  await button("Save model settings").click();
  await expect(button("Save model settings")).toBeDisabled();
  await expect.poll(() => saved).toEqual({ order: ["third", "second", "first", "vendor/four"], defaultModel: "third" });
  await page.setViewportSize({ width: 360, height: 780 });
  await page.addInitScript(() => {
    localStorage.setItem("argus-theme", "light");
    localStorage.setItem("argus-language", "zh-CN");
  });
  await page.reload();
  const list = page.getByRole("list", { name: "Telegram 模型顺序" });
  await expect(list.getByRole("listitem").first()).toContainText("third");
  await button("移出列表 third").click();
  await expect(page.getByRole("combobox", { name: "全局默认模型" })).toHaveValue("");
  await button("保存模型设置").click();
  await expect.poll(() => saved.defaultModel).toBeNull();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  expect(errors).toEqual([]);
});
