import { expect, test } from "@playwright/test";
import { mockGateway, mockWorkbench } from "./gateway";

test("network errors are retryable, expired sessions return to sign in", async ({ page }) => {
  await mockGateway(page);
  await mockWorkbench(page);
  await page.route("**/auth/me", (route) => route.fulfill({ status: 503, json: { detail: "Temporarily offline" } }), { times: 1 });
  await page.goto("/workbench");
  await expect(page.getByRole("heading", { name: /reach the gateway/ })).toBeVisible();
  const token = () => page.evaluate(() => localStorage.getItem("argus.auth.sessionToken"));
  expect(await token()).toBe("fixture");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: "Workbench", exact: true })).toBeVisible();
  await page.route("**/auth/me", (route) => route.fulfill({ status: 401, json: { detail: "Expired" } }));
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Sign in to Argus" })).toBeVisible();
  expect(await token()).toBeNull();
});

test("missing route returns HTTP 404 and offers a way back", async ({ page }) => {
  await mockGateway(page);
  await mockWorkbench(page);
  const response = await page.goto("/unknown-route");
  expect(response?.status()).toBe(404);
  await page.getByRole("link", { name: "Workbench" }).click();
  await expect(page.getByRole("heading", { name: "Workbench", exact: true })).toBeVisible();
});
