import { expect, test } from "@playwright/test";
import { mockGateway } from "./gateway";

test("registration hands off a single key, which disappears after navigation", async ({ page }) => {
  const { requests } = await mockGateway(page, { signedIn: false, registration: true });
  let submitted: unknown;
  await page.route("**/auth/register", (route) => {
    submitted = route.request().postDataJSON();
    return route.fulfill({ json: {
      ok: true, sessionToken: "registered",
      issuedDeveloperApiKey: { keyId: "issued", name: "first", token: "one-time-fixture" },
    } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Create account" }).click();
  await page.getByLabel("Email", { exact: true }).fill("test@example.test");
  await page.getByLabel("Password", { exact: true }).fill("test-passphrase");
  await page.getByRole("button", { name: "Show password" }).click();
  await expect(page.getByLabel("Password", { exact: true })).toHaveAttribute("type", "text");
  await page.getByLabel("Invite code").fill("demo-invite");
  await page.getByRole("button", { name: "Create account" }).click();
  const banner = page.getByRole("region", { name: "New Argus API key" });
  await expect(banner).toContainText("one-time-fixture");
  expect(submitted).toEqual({ email: "test@example.test", password: "test-passphrase", inviteCode: "demo-invite" });
  await banner.getByRole("button", { name: "Copy", exact: true }).click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem("test.clipboard"))).toBe("one-time-fixture");
  expect(await page.evaluate(() => sessionStorage.getItem("argus.developer.justIssued"))).toBeNull();
  await page.getByRole("navigation").getByRole("link", { name: "Dashboard" }).click();
  await expect(page).toHaveTitle("Dashboard · Argus");
  await page.getByRole("navigation").getByRole("link", { name: "API keys" }).click();
  await expect(page.getByRole("heading", { name: "API Keys", exact: true })).toBeVisible();
  await expect(banner).toHaveCount(0);
  await page.getByRole("button", { name: /Account for/ }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in to Argus" })).toBeVisible();
  expect(requests.filter(({ path }) => path === "/auth/logout")).toHaveLength(1);
  expect(await page.evaluate(() => localStorage.getItem("argus.auth.sessionToken"))).toBeNull();
});

test("network errors are retryable, expired sessions return to sign in", async ({ page }) => {
  await mockGateway(page);
  await page.route("**/auth/me", (route) => route.fulfill({ status: 503, json: { detail: "Temporarily offline" } }), { times: 1 });
  await page.goto("/agents");
  await expect(page.getByRole("heading", { name: /reach the gateway/ })).toBeVisible();
  const token = () => page.evaluate(() => localStorage.getItem("argus.auth.sessionToken"));
  expect(await token()).toBe("fixture");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: "Agents", exact: true })).toBeVisible();
  await page.route("**/auth/me", (route) => route.fulfill({ status: 401, json: { detail: "Expired" } }));
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Sign in to Argus" })).toBeVisible();
  expect(await token()).toBeNull();
});

test("members cannot enter administration through direct URLs or quick search", async ({ page }) => {
  const { requests } = await mockGateway(page, { admin: false });
  await page.goto("/settings/");
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.keyboard.press("Control+k");
  const search = page.getByRole("dialog", { name: "Search pages" });
  await expect(search).toBeVisible();
  await expect(search.getByRole("option")).toHaveCount(5);
  await search.getByRole("combobox").fill("nodes");
  await expect(search.getByText("No matching pages")).toBeVisible();
  await search.getByRole("combobox").fill("devices");
  await page.keyboard.press("Enter");
  await expect(page).toHaveTitle("Devices · Argus");
  expect(requests.some(({ path }) => path.startsWith("/admin/"))).toBe(false);
});

test("missing route returns HTTP 404 and offers a way back", async ({ page }) => {
  await mockGateway(page);
  const response = await page.goto("/unknown-route");
  expect(response?.status()).toBe(404);
  await page.getByRole("link", { name: "Back to dashboard" }).click();
  await expect(page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
});

test("a copied install command uses a new enrollment token each time", async ({ page }) => {
  await mockGateway(page);
  let issued = 0;
  await page.route("**/host-agent/enroll-token", (route) => route.fulfill({ json: {
    token: `pair-${++issued}`, ok: true, expiresAtMs: Date.now() + 600_000,
  } }));
  await page.goto("/devices");
  const button = page.getByRole("button", { name: /Copy .* install command/ }).first();
  await expect(button).toBeEnabled();
  expect(issued).toBe(0);
  for (const value of ["pair-1", "pair-2"]) {
    await button.click();
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem("test.clipboard"))).toContain(value);
    await expect(page.locator("body")).not.toContainText(value);
  }
  expect(issued).toBe(2);
});

test("the theme transition persists through refresh and the administrator menu opens the requested page", async ({ page }) => {
  test.slow();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await mockGateway(page);
  await page.goto("/dashboard");
  await page.getByRole("button", { name: "Toggle color theme" }).click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  await expect(page.locator("html")).not.toHaveAttribute("data-magicui-theme-vt", "active");
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  await page.getByRole("button", { name: "Admin", exact: true }).click();
  await page.getByRole("menuitem", { name: "Users", exact: true }).click();
  await expect(page).toHaveTitle("Users · Argus", { timeout: 15_000 });
  await page.keyboard.press("Control+k");
  await page.getByRole("dialog", { name: "Search pages" }).getByRole("combobox").fill("Settings");
  await page.keyboard.press("Enter");
  await expect(page).toHaveTitle("Settings · Argus", { timeout: 15_000 });
  expect(errors).toEqual([]);
});

test("an unavailable clipboard does not issue a pairing token", async ({ page }) => {
  const { requests } = await mockGateway(page);
  await page.goto("/devices");
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }));
  await page.getByRole("button", { name: /Copy .* install command/ }).first().click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("Clipboard unavailable");
  expect(requests.some(({ path }) => path === "/host-agent/enroll-token")).toBe(false);
});
