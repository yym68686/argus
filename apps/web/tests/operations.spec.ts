import { expect, test } from "@playwright/test";
import { mockGateway } from "./gateway";

test("filters and deletion act on the same session, with explicit confirmation", async ({ page }) => {
  await mockGateway(page);
  const deleted: string[] = [];
  const sessions = [
    { sessionId: "alpha", name: "Alpha", status: "running" },
    { sessionId: "beta", name: "Beta", status: "stopped" },
  ];
  await page.route("**/sessions", (route) => route.fulfill({ json: { ok: true, sessions: sessions.filter((s) => !deleted.includes(s.sessionId)) } }));
  await page.route("**/sessions/*", (route) => {
    expect(route.request().method()).toBe("DELETE");
    deleted.push(route.request().url().split("/").at(-1)!);
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto("/my-sessions");
  const search = page.getByRole("searchbox", { name: "Search sessions" });
  await search.fill("beta");
  await expect(page.getByRole("button", { name: "Delete Alpha" })).toHaveCount(0);
  await page.getByRole("button", { name: "Filter by status" }).click();
  await page.getByRole("menuitemradio", { name: "running" }).click();
  await expect(page.getByText("No matching sessions")).toBeVisible();
  await page.getByRole("button", { name: "Clear session search" }).click();
  const button = page.getByRole("button", { name: "Delete Alpha" });
  await button.click();
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(deleted).toEqual([]);
  await expect(button).toBeFocused();
  await button.click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete session" }).click();
  await expect(page.getByRole("button", { name: "Delete Beta" })).toBeVisible();
  await expect(button).toHaveCount(0);
  expect(deleted).toEqual(["alpha"]);
});

test("usage applies account, all-time and row limits together", async ({ page }) => {
  await mockGateway(page);
  const queries: Record<string, string>[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/admin/usage") queries.push(Object.fromEntries(url.searchParams));
  });
  await page.goto("/usage");
  await page.getByRole("combobox", { name: "Account", exact: true }).selectOption("73");
  await page.getByLabel("Hours (0 for all)").fill("0");
  await page.getByLabel("Row limit").fill("501");
  const apply = page.getByRole("button", { name: "Apply filters" });
  await apply.click();
  expect(queries).toEqual([{ hours: "24", limit: "100" }]);
  await page.getByLabel("Row limit").fill("25");
  await apply.click();
  await expect.poll(() => queries.at(-1)).toEqual({ user_id: "73", hours: "0", limit: "25" });
  await expect(page.getByText("All time", { exact: false }).first()).toBeVisible();
});

test("partial settings failures can be retried without contacting a draft gateway", async ({ page }) => {
  const { unknown } = await mockGateway(page);
  const outgoing: string[] = [];
  await page.route("https://example.invalid/**", (route) => {
    outgoing.push(route.request().url());
    return route.abort();
  });
  await page.route("**/readyz", (route) => route.fulfill({ status: 503, json: { ok: false } }), { times: 1 });
  await page.goto("/settings");
  await expect(page.getByRole("main").getByRole("alert")).toContainText("readiness");
  await expect(page.getByText("Failed", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Bot token", { exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByText("Available", { exact: true })).toHaveCount(5);
  const address = page.getByLabel("WebSocket URL", { exact: true });
  const original = await address.inputValue();
  await address.fill("https://example.invalid/ws");
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("WebSocket");
  await address.fill("wss://example.invalid/ws");
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(await page.evaluate(() => localStorage.getItem("argus.gateway.wsUrl"))).toBe(original);
  await page.getByRole("button", { name: "Reset to default URL" }).click();
  await expect(address).toHaveValue(original);
  expect(outgoing).toEqual([]);
  expect(unknown).toEqual([]);
});

test("node jobs stay with their machine and job actions leave the command draft intact", async ({ page }) => {
  await mockGateway(page);
  const calls: unknown[] = [];
  await page.route("**/api/nodes/invoke", (route) => {
    calls.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true, payload: { job: { jobId: "fixture-job" } } } });
  });
  await page.goto("/nodes");
  const command = page.getByRole("textbox", { name: "Command", exact: true });
  const params = page.getByLabel("Params (JSON)");
  const invoke = page.getByRole("button", { name: "Invoke", exact: true });
  await command.fill("system.info");
  await params.fill("{");
  await invoke.click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("valid JSON");
  expect(calls).toEqual([]);
  await params.fill("{}");
  await invoke.click();
  await expect(page.locator("pre")).toContainText("fixture-job");
  await page.getByRole("tab", { name: "Jobs" }).click();
  await expect(page.getByLabel("Job ID")).toHaveValue("fixture-job");
  await page.getByRole("button", { name: "Kill" }).click();
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(calls).toEqual([{ node: "node-a", command: "system.info", timeoutMs: 30000, params: {} }]);
  await page.getByRole("button", { name: "Logs", exact: true }).click();
  await expect(page.locator("pre")).toContainText("fixture-job");
  await page.getByRole("tab", { name: "Command" }).click();
  await expect(command).toHaveValue("system.info");
  await page.getByRole("combobox", { name: "Node" }).selectOption("node-b");
  await page.getByRole("tab", { name: "Jobs" }).click();
  await expect(page.getByLabel("Job ID")).toHaveValue("");
  await expect(page.getByRole("button", { name: "Kill" })).toBeDisabled();
  await expect(page.locator("pre")).not.toContainText("fixture-job");
  expect(calls.at(-1)).toEqual({ node: "node-a", command: "process.logs", timeoutMs: 30000, params: { jobId: "fixture-job", tailBytes: 65536 } });
});
