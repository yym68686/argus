import { expect, test } from "@playwright/test";
import { mockGateway, mockWorkbench } from "./gateway";

test("language changes preserve login input and translate errors, titles and registration hints", async ({ page }) => {
  await mockGateway(page, { signedIn: false, registration: true });
  await page.route("**/auth/login", (route) => route.fulfill({ status: 401, json: { detail: "Invalid email or password" } }));
  await page.goto("/workbench");
  await page.getByLabel("Email or username").fill("member@example.test");
  await page.getByLabel("Password", { exact: true }).fill("wrong password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("main").getByRole("alert")).toHaveText("Invalid email or password");
  await page.getByRole("button", { name: "切换到中文" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  await expect(page).toHaveTitle("登录 · Argus");
  await expect(page.getByRole("main").getByRole("alert")).toHaveText("邮箱或密码错误");
  await expect(page.getByLabel("邮箱或用户名")).toHaveValue("member@example.test");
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
  await page.goto("/workbench");
  await expect(page.getByRole("main").getByRole("alert")).toHaveText("Your session has expired. Sign in again.");
  await page.getByRole("button", { name: "切换到中文" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toHaveText("会话已过期，请重新登录。");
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

test("the static first paint uses an account skeleton before application scripts load", async ({ page }) => {
  await mockGateway(page);
  await mockWorkbench(page);
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => { resume = resolve; });
  await page.route(/\/_next\/static\/.*\.js(?:\?.*)?$/, async (route) => {
    await paused;
    await route.continue();
  });
  await page.goto("/workbench", { waitUntil: "commit" });
  try {
    await expect(page.locator('[data-initial-shell="account"]')).toBeVisible();
    await expect(page.locator('[data-initial-shell="guest"]')).toBeHidden();
    await expect(page.getByText("Demo agent")).toHaveCount(0);
  } finally {
    resume();
  }
  await expect(page.getByRole("heading", { name: "Workbench", level: 1 })).toBeVisible();
  await expect(page.locator("[data-initial-shell]")).toHaveCount(0);
});
