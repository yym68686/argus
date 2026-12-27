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
