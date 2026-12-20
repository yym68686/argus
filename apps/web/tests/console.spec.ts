import { expect, test, type Page } from "@playwright/test";

import { mockGateway, mockWorkbench } from "./gateway";

const routes = {
  dashboard: "Dashboard", agents: "Agents", "my-sessions": "Sessions", devices: "Devices", "api-keys": "API Keys",
  usage: "Usage", "session-fleet": "All Sessions", users: "Users", settings: "Settings", nodes: "Nodes", workbench: "Workbench",
};

async function expectFitsWidth(page: Page) {
  await expect.poll(() => page.evaluate(() =>
    document.documentElement.scrollWidth <= innerWidth &&
    document.querySelector("main")!.getBoundingClientRect().right <= innerWidth + 1,
  )).toBe(true);
}

for (const [route, title] of Object.entries(routes)) {
  test(`/${route} hydrates for an administrator`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const { unknown } = await mockGateway(page, { webgl: false });
    if (route === "workbench") await mockWorkbench(page);
    expect((await page.goto(`/${route}`, { waitUntil: "domcontentloaded" }))?.status()).toBe(200);
    await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
    const nav = page.getByRole("navigation", { name: "Console", includeHidden: true });
    const mobile = page.getByRole("button", { name: "Open navigation" });
    for (const width of [1920, 1440, 1024, 768, 375, 320]) {
      await page.setViewportSize({ width, height: 900 });
      if (width >= 1024) {
        await expect(nav).toBeVisible();
        await expect(mobile).toBeHidden();
        if (["dashboard", "agents", "my-sessions", "api-keys", "devices"].includes(route)) {
          await expect(nav.locator('a[aria-current="page"]')).toHaveAttribute("href", `/${route}`);
        } else {
          await expect(nav.getByRole("button", { name: "Admin" })).toBeVisible();
        }
      } else {
        await expect(nav).toBeHidden();
        await expect(mobile).toBeVisible();
      }
      await expectFitsWidth(page);
    }
    expect(errors).toEqual([]);
    expect(unknown).toEqual([]);
  });
}

test("dashboard metrics reflow, and both usage windows are accessible", async ({ page }) => {
  await mockGateway(page, { webgl: false });
  await page.goto("/dashboard");
  const overview = page.getByRole("region", { name: "Activity overview" });
  const account = page.getByRole("region", { name: "Account" });
  const capacity = page.getByRole("region", { name: "Capacity" });
  const agents = overview.getByText("Agents", { exact: true });
  const tokens = overview.getByText("24h tokens", { exact: true });
  const spend = overview.getByText("Est. spend", { exact: true });
  await expect(async () => {
    const [agentsBox, tokensBox, spendBox] = await Promise.all([
      agents.boundingBox(), tokens.boundingBox(), spend.boundingBox(),
    ]);
    expect(agentsBox && tokensBox && spendBox).toBeTruthy();
    expect(tokensBox!.x).toBeGreaterThan(agentsBox!.x);
    expect(spendBox!.y).toBeCloseTo(agentsBox!.y, 0);
  }).toPass({ timeout: 5000 });
  await expect(account).toBeVisible();
  await expect(capacity).toBeVisible();
  await page.getByRole("tab", { name: "All time" }).click();
  await expect(page.getByRole("tab", { name: "All time" })).toHaveAttribute("aria-selected", "true");
  await page.setViewportSize({ width: 375, height: 900 });
  expect((await spend.boundingBox())!.y).toBeGreaterThan((await agents.boundingBox())!.y);
});

test("sign-in, registration mode and non-admin scope", async ({ page }) => {
  const { requests } = await mockGateway(page, { admin: false, signedIn: false, registration: true, webgl: false });
  await page.goto("/dashboard");
  await expect(page.getByRole("heading", { name: "Sign in to Argus" })).toBeVisible();
  await expectFitsWidth(page);
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(page.getByLabel("Invite code")).toBeVisible();
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByLabel("Email or Telegram ID").fill("operator@example.test");
  await page.getByLabel("Password", { exact: true }).fill("fixture-password");
  const sessionChecked = page.waitForResponse((response) => new URL(response.url()).pathname === "/auth/me");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await (await sessionChecked).finished();
  await expect(page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  expect(requests.find((call) => call.path === "/auth/login")?.body).toEqual({ identity: "operator@example.test", password: "fixture-password" });
  await page.goto("/users");
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByRole("link", { name: "Workbench" })).toHaveCount(0);
  expect(requests.some((call) => call.path === "/admin/users")).toBe(false);
});

test("destructive confirmation cancels without a request and submits exactly once", async ({ page }) => {
  const { requests } = await mockGateway(page);
  await page.goto("/api-keys");
  const revoke = page.getByRole("button", { name: "Revoke", exact: true });
  await revoke.click();
  const confirm = page.getByRole("alertdialog", { name: "Revoke Argus API key?" });
  await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(confirm).toBeHidden();
  await expect(revoke).toBeFocused();
  expect(requests.filter(({ method }) => method === "DELETE")).toHaveLength(0);
  await revoke.click();
  await confirm.getByRole("button", { name: "Revoke key" }).click();
  await expect(page.getByText("No Argus API keys")).toBeVisible();
  expect(requests.filter(({ method }) => method === "DELETE")).toHaveLength(1);
});

test("user directory keeps single-line rows and targets the correct user from its action menu", async ({ page }) => {
  const { requests, unknown } = await mockGateway(page, { webgl: false });
  await page.goto("/users");
  const roster = page.getByRole("region", { name: "User directory" });
  const table = roster.getByRole("table", { name: "User directory" });
  const memberDetails = page.getByRole("dialog", { name: "member@example.test" });
  const adminDetails = page.getByRole("dialog", { name: "operator@example.test" });
  const memberRow = table.getByRole("row", { name: /member@example\.test/ });
  const memberActions = memberRow.getByRole("button", { name: "Actions for member@example.test" });
  const adminActions = table.getByRole("button", { name: "Actions for operator@example.test" });
  const adminMenu = page.getByRole("menu", { name: "Actions for operator@example.test", exact: true });
  const memberMenu = page.getByRole("menu", { name: "Actions for member@example.test", exact: true });
  const deleteRequests = () => requests.filter((request) => request.method === "DELETE");

  await expect(table.getByRole("row")).toHaveCount(3);
  await expect(table.getByRole("columnheader", { name: "Current agent" })).toHaveCount(1);
  await expect(memberRow.getByRole("cell", { name: "model-b" })).toBeVisible();
  await expect(memberRow.getByRole("cell", { name: "Web · TG" })).toBeVisible();
  await expect(memberRow.getByRole("rowheader")).toHaveCSS("white-space", "nowrap");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("main").getByText("Agent creation limit")).toHaveCount(0);
  expect(requests.filter(({ path }) => /^\/admin\/users\/\d+$/.test(path))).toHaveLength(0);

  await adminActions.press("Enter");
  await expect(adminMenu.getByRole("menuitem", { name: "Delete user" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(adminActions).toBeFocused();

  await page.setViewportSize({ width: 375, height: 800 });
  await expect.poll(() => roster.evaluate((element) =>
    element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight,
  )).toBe(true);
  await expect(table.getByRole("columnheader", { name: "Current agent" })).toBeHidden();
  const rosterBounds = (await roster.boundingBox())!;
  const actionsBounds = (await memberActions.boundingBox())!;
  expect(actionsBounds.x + actionsBounds.width).toBeLessThanOrEqual(rosterBounds.x + rosterBounds.width);
  await expectFitsWidth(page);
  await memberActions.click();
  await memberMenu.getByRole("menuitem", { name: "View details" }).click();
  await expect(memberDetails.getByRole("button", { name: "Close", exact: true })).toBeFocused();
  await expect(memberDetails.getByText("@member_tg", { exact: true })).toBeVisible();
  await expect(memberDetails.getByRole("heading", { name: "Agent creation limit" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(memberDetails).toBeHidden();
  await expect(page.locator('[data-slot="dialog-content"]')).toHaveCount(0);
  await expect(memberActions).toBeFocused();

  await adminActions.click();
  await adminMenu.getByRole("menuitem", { name: "View details" }).click();
  const agentActions = adminDetails.getByRole("button", { name: "Actions for Second agent" });
  await agentActions.click();
  await page.getByRole("menuitem", { name: "View details" }).click();
  const nested = page.getByRole("dialog", { name: "Second agent" });
  await expect(nested.getByText("agent-b", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(nested).toBeHidden();
  await expect(agentActions).toBeFocused();
  await adminDetails.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.locator('[data-slot="dialog-content"]')).toHaveCount(0);
  await expect(adminActions).toBeFocused();
  await memberActions.click();
  await memberMenu.getByRole("menuitem", { name: "Delete user" }).click();
  const confirmation = page.getByRole("alertdialog", { name: "Delete user?" });
  await expect(confirmation).toContainText("Delete member@example.test?");
  await confirmation.getByRole("button", { name: "Cancel" }).click();
  await expect(page.locator('[data-slot="alert-dialog-content"]')).toHaveCount(0);
  await expect(memberActions).toBeFocused();
  expect(deleteRequests()).toHaveLength(0);

  await memberActions.click();
  await memberMenu.getByRole("menuitem", { name: "Delete user" }).click();
  await confirmation.getByRole("button", { name: "Delete user", exact: true }).click();
  await expect(memberRow).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(deleteRequests().map(({ path }) => path)).toEqual(["/admin/users/73"]);
  expect(unknown).toEqual([]);
});

test("user details can delete owned agents from the row menu", async ({ page }) => {
  const { requests, unknown } = await mockGateway(page, { webgl: false });
  await page.goto("/users");
  const adminDetails = page.getByRole("dialog", { name: "operator@example.test" });
  const mainActions = adminDetails.getByRole("button", { name: "Actions for Demo agent" });
  const secondaryActions = adminDetails.getByRole("button", { name: "Actions for Second agent" });
  const view = page.getByRole("menuitem", { name: "View details" });
  const remove = page.getByRole("menuitem", { name: "Delete agent" });
  const confirmation = page.getByRole("alertdialog", { name: "Delete agent?" });
  const confirmDeletion = confirmation.getByRole("button", { name: "Delete agent" });
  const deletions = () => requests.filter(({ method }) => method === "DELETE").map(({ path }) => path);

  await page.getByRole("button", { name: "Actions for operator@example.test" }).click();
  await view.click();
  await secondaryActions.press("Enter");
  await remove.press("Enter");
  await expect(confirmation).toContainText("Delete Second agent?");
  await expect(confirmation.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(confirmation).toBeHidden();
  await expect(secondaryActions).toBeFocused();
  expect(deletions()).toEqual([]);

  await secondaryActions.click();
  await remove.click();
  await confirmDeletion.click();
  await expect(secondaryActions).toHaveCount(0);
  await expect(adminDetails.getByRole("button", { name: "New agent" })).toBeFocused();
  expect(deletions()).toEqual(["/admin/users/42/agents/agent-b"]);

  await mainActions.click();
  await remove.click();
  await expect(confirmation).toContainText("removes the user's default agent and clears chat bindings");
  await confirmDeletion.click();
  await expect(mainActions).toHaveCount(0);
  await adminDetails.getByRole("button", { name: "Actions for Shared agent" }).press("Enter");
  await expect(remove).toBeDisabled();
  expect(deletions()).toEqual(["/admin/users/42/agents/agent-b", "/admin/users/42/agents/agent-a"]);
  expect(unknown).toEqual([]);
});

test("Users toolbar searches the full directory and paginates without a list scrollbar", async ({ page }) => {
  const { requests, unknown } = await mockGateway(page, { webgl: false, extraUsers: 16 });
  await page.goto("/users");
  const head = page.getByRole("main").getByRole("heading", { name: "Users", exact: true });
  const search = page.getByRole("searchbox", { name: "Search users" });
  const refresh = page.getByRole("button", { name: "Refresh" });
  const create = page.getByRole("button", { name: "New user" });
  const table = page.getByRole("table", { name: "User directory" });
  const pager = page.getByRole("navigation", { name: "User pagination" });
  const previous = pager.getByRole("button", { name: "Previous page" });
  const next = pager.getByRole("button", { name: "Next page" });

  await expect(head).toBeVisible();
  await expect(page.getByRole("main")).not.toContainText(/Administration|Inspect users|Fleet roster|Users \(18\)/);
  const headingBounds = (await head.boundingBox())!;
  for (const action of [refresh, search, create]) {
    const bounds = (await action.boundingBox())!;
    expect(bounds.y).toBeLessThan(headingBounds.y + headingBounds.height);
    expect(bounds.y + bounds.height).toBeGreaterThan(headingBounds.y);
  }

  await expect.poll(() => table.getByRole("row").count()).toBeGreaterThan(11);
  const firstPageSize = await table.getByRole("row").count() - 1;
  expect(firstPageSize).toBeGreaterThan(10);
  await expect(pager.getByText(`1–${firstPageSize} of 18`)).toBeVisible();
  await expect(previous).toBeDisabled();
  await expect(table.getByText("page-user-16@example.test")).toHaveCount(0);
  await next.click();
  await expect(table.getByRole("row")).toHaveCount(19 - firstPageSize);
  await expect(pager.getByText(`${firstPageSize + 1}–18 of 18`)).toBeVisible();
  await expect(next).toBeDisabled();
  await expect(table.getByText("page-user-16@example.test")).toBeVisible();

  await search.fill(" @MEMBER_TG ");
  await expect(table.getByRole("row")).toHaveCount(2);
  await expect(table.getByText("member@example.test")).toBeVisible();
  await expect(pager.getByText("Page 1 of 1")).toBeVisible();
  await search.fill("not-a-user");
  await expect(page.getByText("No matching users")).toBeVisible();
  await page.getByRole("button", { name: "Clear user search" }).click();
  await expect(pager.getByText(`1–${firstPageSize} of 18`)).toBeVisible();

  await create.click();
  const modal = page.getByRole("dialog", { name: "New user", exact: true });
  await modal.getByRole("textbox", { name: "Telegram user ID" }).fill("7301");
  await modal.getByRole("button", { name: "Bootstrap" }).click();
  await expect(modal).toBeHidden();
  await expect(create).toBeFocused();
  await expect(table.getByText("new@example.test")).toBeVisible();
  await expect(pager.getByText(`1–${firstPageSize} of 19`)).toBeVisible();
  expect(requests.some(({ path, method }) => path === "/admin/users/7301/bootstrap" && method === "POST")).toBe(true);
  expect(unknown).toEqual([]);
});

test("Users fits the viewport and keeps all visible rows and pagination accessible when resized", async ({ page }) => {
  await mockGateway(page, { webgl: false, extraUsers: 38 });
  await page.goto("/users");
  const roster = page.getByRole("region", { name: "User directory" });
  const pager = page.getByRole("navigation", { name: "User pagination" });
  const rows = roster.getByRole("row").filter({ has: page.getByRole("rowheader") });
  const next = pager.getByRole("button", { name: "Next page" });

  const expectFitsViewport = async () => {
    await expect.poll(() => page.evaluate(() => {
      const root = document.scrollingElement!;
      const main = document.querySelector("main")!;
      const roster = document.querySelector('[aria-label="User directory"]')!;
      const table = roster.querySelector("table")!;
      const pager = document.querySelector('[aria-label="User pagination"]')!;
      return root.scrollHeight <= root.clientHeight
        && Math.abs(main.getBoundingClientRect().bottom - window.innerHeight) <= 1
        && table.getBoundingClientRect().bottom <= roster.getBoundingClientRect().bottom + 1
        && pager.getBoundingClientRect().bottom <= window.innerHeight
        && window.innerHeight - pager.getBoundingClientRect().bottom < 70;
    })).toBe(true);
  };

  await expect(rows.first()).toBeVisible();
  await expect.poll(() => rows.count()).toBeGreaterThan(10);
  await expectFitsViewport();
  const tallCount = await rows.count();
  await next.click();
  const previousFirstUser = await rows.first().getByRole("rowheader").innerText();
  await page.setViewportSize({ width: 1440, height: 550 });
  await expect.poll(() => rows.count()).toBeLessThan(tallCount);
  await expectFitsViewport();
  await expect(rows.getByRole("rowheader", { name: previousFirstUser, exact: true })).toBeVisible();

  await page.setViewportSize({ width: 375, height: 300 });
  await expectFitsViewport();
  const menuButton = rows.last().getByRole("button", { name: /^Actions for/ });
  await expect(menuButton).toBeInViewport();
  await menuButton.click();
  await expect(page.getByRole("menuitem", { name: "View details" })).toBeInViewport();
  await page.keyboard.press("Escape");

  const search = page.getByRole("searchbox", { name: "Search users" });
  await search.fill("member@example.test");
  await expect(rows).toHaveCount(1);
  await expectFitsViewport();
  await expect(pager.getByText("Page 1 of 1")).toBeVisible();
  await roster.hover();
  await page.mouse.wheel(0, 500);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
});

test("Users displays full email addresses and paginates wrapped rows", async ({ page }) => {
  const email = "account.1795181404@example.test";
  const longEmail = "long-account-name-for-operators-with-several-teams@restricted.example.test";
  const extraLongEmail = `${"w".repeat(64)}@${"w".repeat(63)}.${"w".repeat(63)}.${"w".repeat(63)}.example.test`;
  await mockGateway(page, { webgl: false, extraUsers: 10, extraUserEmails: { 0: email, 2: longEmail, 9: extraLongEmail } });
  await page.setViewportSize({ width: 1512, height: 930 });
  await page.goto("/users");
  const roster = page.getByRole("region", { name: "User directory" });
  const pageNav = page.getByRole("navigation", { name: "User pagination" });
  const rows = roster.getByRole("rowheader");
  const label = (name: string) => rows.filter({ hasText: name }).getByText(name, { exact: true });
  const countVisibleLines = (name: string) => label(name).evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const bounds = element.getBoundingClientRect();
    const lines = [...range.getClientRects()];
    if (lines.some((line) => line.right > bounds.right + 1 || line.bottom > bounds.bottom + 1)) return 0;
    return lines.length;
  });

  await expect(label(email)).toBeVisible();
  await expect.poll(() => countVisibleLines(email)).toBe(1);
  await expect.poll(() => countVisibleLines(longEmail)).toBeGreaterThan(0);

  await page.setViewportSize({ width: 375, height: 340 });
  const seen: string[] = [];
  const next = pageNav.getByRole("button", { name: "Next page" });
  const expectTableFits = () => expect.poll(() => roster.evaluate((element) => {
    const table = element.querySelector("table")!;
    const root = document.scrollingElement!;
    return table.getBoundingClientRect().bottom <= element.getBoundingClientRect().bottom + 1
      && root.scrollHeight <= root.clientHeight && root.scrollWidth <= root.clientWidth;
  })).toBe(true);
  for (let index = 0; index < 12; index += 1) {
    await expectTableFits();
    await expect(roster.getByRole("button", { name: /^Actions for/ }).last()).toBeInViewport();
    const names = await rows.allTextContents();
    if (names.includes(longEmail)) await expect.poll(() => countVisibleLines(longEmail)).toBeGreaterThan(1);
    seen.push(...names);
    if (await next.isDisabled()) break;
    await next.click();
  }
  const expected = ["operator@example.test", "member@example.test", email, "page-user-2@example.test", longEmail,
    ...Array.from({ length: 6 }, (_, index) => `page-user-${index + 4}@example.test`), extraLongEmail];
  expect(seen).toEqual(expected);

  const overflowingEmail = label(extraLongEmail);
  await expect(overflowingEmail).toHaveAttribute("tabindex", "0");
  await overflowingEmail.focus();
  await page.keyboard.press("End");
  await expect.poll(() => overflowingEmail.evaluate((element) =>
    element.scrollTop > 0 && element.scrollHeight - element.clientHeight - element.scrollTop <= 1,
  )).toBe(true);
  await expectTableFits();
  await pageNav.getByRole("button", { name: "Previous page" }).click();
  await expect(label("page-user-9@example.test")).toBeVisible();

  await page.setViewportSize({ width: 320, height: 320 });
  const search = page.getByRole("searchbox", { name: "Search users" });
  await search.fill("account.1795181404");
  await expect(rows).toHaveCount(1);
  await expect.poll(() => countVisibleLines(email)).toBeGreaterThan(1);
  await expectTableFits();
  await search.fill(longEmail);
  await expect(label(longEmail)).toBeVisible();
  await page.getByRole("button", { name: "Clear user search" }).click();
  await expect(label("operator@example.test")).toBeVisible();
});

test("Users can ban and unban a specific row, and must confirm a ban", async ({ page }) => {
  const { requests, unknown } = await mockGateway(page, { webgl: false });
  await page.goto("/users");
  const row = page.getByRole("row", { name: /member@example\.test/ });
  const ban = row.getByRole("button", { name: "Ban member@example.test" });
  const unban = row.getByRole("button", { name: "Unban member@example.test" });
  const dialog = page.getByRole("alertdialog", { name: "Ban user?" });
  const changes = () => requests.filter(({ path }) => path.endsWith("/ban"));
  await expect(page.getByRole("button", { name: "Ban operator@example.test" })).toBeDisabled();
  await ban.click();
  await expect(dialog).toContainText("Ban member@example.test?");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(page.locator('[data-slot="alert-dialog-content"]')).toHaveCount(0);
  await expect(ban).toBeFocused();
  expect(changes()).toEqual([]);

  await ban.click();
  await dialog.getByRole("button", { name: "Ban user", exact: true }).click();
  await expect(page.locator('[data-slot="alert-dialog-content"]')).toHaveCount(0);
  await expect(row.getByRole("cell", { name: "Banned", exact: true })).toBeVisible();
  await expect(unban).toBeEnabled();
  await unban.click();
  await expect(row.getByRole("cell", { name: "Initialized", exact: true })).toBeVisible();
  expect(changes()).toEqual([
    { method: "PUT", path: "/admin/users/73/ban", body: { banned: true } },
    { method: "PUT", path: "/admin/users/73/ban", body: { banned: false } },
  ]);
  expect(unknown).toEqual([]);
});

test("a closed user detail request cannot replace another user's details", async ({ page }) => {
  await mockGateway(page, { webgl: false });
  let releaseMember!: () => void;
  const memberResponse = new Promise<void>((resolve) => { releaseMember = resolve; });
  await page.route("**/admin/users/73", async (route) => {
    await memberResponse;
    await route.fallback();
  });
  await page.goto("/users");
  const memberRequested = page.waitForRequest("**/admin/users/73");
  await page.getByRole("button", { name: "Actions for member@example.test" }).click();
  await page.getByRole("menu", { name: "Actions for member@example.test", exact: true }).getByRole("menuitem", { name: "View details" }).click();
  const member = page.getByRole("dialog", { name: "member@example.test" });
  await expect(member.getByRole("status")).toContainText("Loading user details");
  await memberRequested;
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-slot="dialog-content"]')).toHaveCount(0);
  await page.getByRole("button", { name: "Actions for operator@example.test" }).click();
  await page.getByRole("menu", { name: "Actions for operator@example.test", exact: true }).getByRole("menuitem", { name: "View details" }).click();
  const details = page.getByRole("dialog", { name: "operator@example.test" });
  await expect(details.getByRole("heading", { name: "Overview" })).toBeVisible();
  const finished = page.waitForResponse((response) => response.url().endsWith("/admin/users/73"));
  releaseMember();
  await finished;
  await expect(details.getByRole("heading", { name: "Overview" })).toBeVisible();
  await expect(details.getByText("@member_tg", { exact: true })).toHaveCount(0);
});

test("provider form retains the API contract and password masking", async ({ page }) => {
  const { requests } = await mockGateway(page, { webgl: false });
  await page.goto("/api-keys");
  const add = page.getByRole("button", { name: "Add Provider", exact: true });
  await add.click();
  const dialog = page.getByRole("dialog", { name: "Add provider" });
  await dialog.getByLabel("Provider", { exact: true }).fill("Fixture provider");
  await dialog.getByLabel("Base URL").fill("https://provider.example.test/v1");
  await expect(dialog.getByLabel("Provider API key")).toHaveAttribute("type", "password");
  await dialog.getByLabel("Provider API key").fill("fixture-key");
  await dialog.getByRole("button", { name: "Add Provider", exact: true }).click();
  await expect(page.locator('[data-slot="dialog-content"]')).toHaveCount(0);
  const actions = page.getByRole("button", { name: "Actions for Fixture provider" });
  await expect(actions).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(requests.filter(({ method, path }) => method === "POST" && path === "/me/channels")).toEqual([{
    method: "POST", path: "/me/channels", body: { name: "Fixture provider", baseUrl: "https://provider.example.test/v1", apiKey: "fixture-key" },
  }]);
  await actions.click();
  await page.getByRole("menuitem", { name: "View details" }).click();
  const details = page.getByRole("dialog", { name: "Fixture provider" });
  await expect(details.getByText("https://provider.example.test/v1")).toBeVisible();
  const keyInput = details.getByLabel("New API key");
  await expect(keyInput).toHaveAttribute("type", "password");
  await keyInput.fill("draft-key");
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-slot="dialog-content"]')).toHaveCount(0);
  await expect(actions).toBeFocused();
  await actions.click();
  await page.getByRole("menuitem", { name: "View details" }).click();
  await expect(keyInput).toHaveValue("");
  await details.getByRole("button", { name: "Delete Provider", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete provider" }).click();
  await expect(details).toBeHidden();
  await expect(add).toBeFocused();
  expect(requests.filter(({ method }) => method === "DELETE").map(({ path }) => path)).toEqual(["/me/channels/provider-a"]);
});

test("agents and nodes open only the requested record and restore menu focus", async ({ page }) => {
  const { requests } = await mockGateway(page, { webgl: false });
  await page.goto("/agents");
  const secondAgent = page.getByRole("button", { name: "Actions for Second agent" });
  await expect(secondAgent).toBeVisible();
  await expect(page.getByText("Connection info", { exact: true })).toHaveCount(0);
  const agentLoads = requests.filter(({ path }) => path === "/me/agents").length;
  await secondAgent.press("Enter");
  const view = page.getByRole("menuitem", { name: "View details" });
  await view.press("Enter");
  const agentDetails = page.getByRole("dialog", { name: "Second agent" });
  await expect(agentDetails.getByText("agent-b", { exact: true })).toBeVisible();
  await expect(agentDetails.getByText("Connection info", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(secondAgent).toBeFocused();
  expect(requests.filter(({ path }) => path === "/me/agents")).toHaveLength(agentLoads);

  await page.goto("/nodes");
  const target = page.getByRole("combobox", { name: "Node" });
  await expect(target).toHaveValue("node-a");
  const secondNode = page.getByRole("button", { name: "Actions for Second node" });
  await secondNode.click();
  await view.click();
  const nodeDetails = page.getByRole("dialog", { name: "Second node" });
  await expect(nodeDetails.getByText("node-b", { exact: true })).toBeVisible();
  await expect(nodeDetails.getByText("Darwin", { exact: true })).toBeVisible();
  await expect(nodeDetails.getByText("system.info", { exact: true })).toBeVisible();
  await nodeDetails.getByRole("button", { name: "Close", exact: true }).click();
  await expect(secondNode).toBeFocused();
  await expect(target).toHaveValue("node-a");
});

test("mobile navigation, theme and device copy remain usable without WebGL2", async ({ page }) => {
  await mockGateway(page, { admin: false, webgl: false });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/devices");
  const copy = page.getByRole("button", { name: /Copy .* install command/ }).first();
  await copy.click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem("test.clipboard"))).toContain("fixture-enroll-token");
  await page.getByRole("button", { name: "Open navigation" }).click();
  const navigation = page.getByRole("dialog", { name: "Navigation" });
  await navigation.getByRole("button", { name: "Toggle color theme" }).click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  await expect(navigation.getByRole("link", { name: "Agents" })).toBeVisible();
  await navigation.getByRole("link", { name: "Dashboard" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Dashboard" })).toBeVisible();
  await expect(navigation).toBeHidden();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("session sharing uses the owner popover and the existing mutation", async ({ page }) => {
  const { requests } = await mockGateway(page);
  await page.goto("/my-sessions");
  await page.getByRole("button", { name: "Manage sharing for Demo session" }).click();
  await page.getByRole("textbox", { name: "Account to share with" }).fill("member@example.test");
  await page.getByRole("button", { name: "Share", exact: true }).click();
  await expect(page.getByRole("button", { name: "Remove member@example.test" })).toBeVisible();
  expect(requests.find((call) => call.path === "/me/agents/agent-a/shares")?.body).toEqual({ account: "member@example.test" });
});

test("Workbench restores threads, filters locally and does not send during composition", async ({ page }) => {
  await mockGateway(page, { webgl: false });
  const calls = await mockWorkbench(page);
  await page.goto("/workbench");
  const filter = page.getByRole("textbox", { name: "Filter sessions" });
  await expect(page.getByRole("button", { name: "Demo thread", exact: true })).toBeVisible();
  await filter.fill("not a session");
  await expect(page.getByText("No sessions match the filter.")).toBeVisible();
  await filter.fill("");
  await page.getByRole("button", { name: "Demo thread", exact: true }).click();
  await expect.poll(() => calls).toContain("thread/resume");
  await page.getByRole("button", { name: "Thread menu for Demo thread" }).click();
  await expect(page.getByRole("menuitem", { name: "Copy thread ID" })).toBeVisible();
  await page.keyboard.press("Escape");
  const editor = page.getByRole("textbox", { name: "Message Argus" });
  await editor.fill("你好");
  await editor.dispatchEvent("compositionstart");
  await editor.press("Enter");
  await editor.dispatchEvent("compositionend");
  expect(calls).not.toContain("argus/input/enqueue");
  await editor.fill("first line");
  await editor.press("End");
  await editor.press("Shift+Enter");
  await editor.pressSequentially("second line");
  await expect(editor).toHaveValue("first line\nsecond line");
  await page.getByRole("tab", { name: "Connection" }).click();
  await expect(page.getByRole("combobox", { name: "Approval policy" })).toBeVisible();
  await page.getByRole("tab", { name: "Chat" }).click();
  await expect(editor).toHaveValue("first line\nsecond line");
  await editor.press("Enter");
  await expect.poll(() => calls.filter((method) => method === "argus/input/enqueue").length).toBe(1);
  await expect(page.getByText("Fixture response")).toBeVisible();
  const table = page.getByRole("table");
  await expect(table.getByRole("columnheader", { name: "Service" })).toHaveCount(1);
  const gateway = table.getByRole("cell", { name: "Gateway" });
  const healthy = table.getByRole("cell", { name: "Healthy" });
  await expect(gateway).toContainText("Gateway");
  expect((await gateway.boundingBox())!.x).toBeLessThan((await healthy.boundingBox())!.x);
});
