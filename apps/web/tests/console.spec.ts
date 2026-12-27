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
