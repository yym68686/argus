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

test("admin deletion identifies the agent and shows progress until removal is confirmed", async ({ page }) => {
  await mockGateway(page);
  const target = { sessionId: "aabbccddee01", containerId: "app_original", name: "main", agentId: "u2-main", provider: "fugue" };
  const other = { ...target, containerId: "app_other", sessionId: "aabbccddee02", agentId: "u3-main", status: "deployed" };
  let deletes = 0;
  let checks = 0;
  await page.route("**/admin/sessions", (route) => {
    if (deletes) checks++;
    const sessions = checks > 1 ? [other] : [other, { ...target, status: deletes ? "deleting" : "deployed" }];
    return route.fulfill({ json: { ok: true, sessions } });
  });
  await page.route("**/admin/sessions/*", (route) => {
    const url = new URL(route.request().url());
    expect(url.pathname).toBe("/admin/sessions/aabbccddee01");
    expect(url.searchParams.get("expectedContainerId")).toBe(target.containerId);
    expect(route.request().method()).toBe("DELETE");
    deletes++;
    return route.fulfill({ status: 202, json: { ok: true, sessionId: target.sessionId, status: "deleting" } });
  });
  await page.goto("/session-fleet");
  const row = page.getByRole("row").filter({ hasText: target.agentId });
  const remove = row.getByRole("button", { name: "Delete u2-main" });
  await remove.click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText(target.agentId);
  await expect(dialog).toContainText(target.sessionId);
  await dialog.getByRole("button", { name: "Delete session" }).click();
  await expect(row.getByText("Deleting", { exact: true })).toBeVisible();
  await expect(remove).toBeDisabled();
  await expect(page.getByText("Session deleted", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("cell", { name: other.agentId, exact: true })).toBeVisible();
  await expect(row).toHaveCount(0, { timeout: 12000 });
  await expect(page.getByText("Session deleted", { exact: true })).toBeVisible();
  expect(deletes).toBe(1);
});

test("mobile fleet shows the exact agent for duplicate session names", async ({ page }) => {
  await mockGateway(page);
  await page.setViewportSize({ width: 320, height: 720 });
  await page.route("**/admin/sessions", (route) => route.fulfill({ json: { ok: true, sessions: [
    { name: "main", sessionId: "ab1234567890", agentId: "u8071919614-main", status: "deployed" },
    { name: "main", sessionId: "ab1234567891", agentId: "u8-main", status: "delete_failed" },
  ] } }));
  await page.goto("/session-fleet");
  await expect(page.getByRole("button", { name: /main.*u8-main/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete u8071919614-main" })).toBeVisible();
  await page.getByRole("button", { name: "Retry deletion of u8-main" }).click();
  await expect(page.getByRole("alertdialog")).toContainText("ab1234567891");
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(await page.locator(".table-scroll").evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});

test("a failed asynchronous deletion keeps the session available for explicit retry", async ({ page }) => {
  await mockGateway(page);
  const sessionId = "ab1234567890";
  let failed = false;
  let deletes = 0;
  await page.route("**/sessions", (route) => route.fulfill({ json: { ok: true, sessions: [
    { sessionId, name: "Remote", status: failed ? "delete_failed" : "deleting" },
  ] } }));
  await page.route("**/sessions/*", (route) => {
    deletes++;
    return route.fulfill({ status: 202, json: { ok: true, sessionId, status: "deleting" } });
  });
  await page.goto("/my-sessions");
  await expect(page.getByRole("button", { name: "Delete Remote" })).toBeDisabled();
  failed = true;
  await expect(page.getByText("Deletion failed", { exact: true })).toBeVisible({ timeout: 8000 });
  await expect(page.getByText("Session deleted", { exact: true })).toHaveCount(0);
  const retry = page.getByRole("button", { name: "Retry deletion of Remote" });
  expect(deletes).toBe(0);
  await retry.click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete session" }).click();
  await expect(page.getByRole("button", { name: "Delete Remote" })).toBeDisabled();
  expect(deletes).toBe(1);
});

test("Chinese session details follow deletion progress through a failed refresh", async ({ page }) => {
  await mockGateway(page);
  let reads = 0;
  await page.route("**/sessions", (route) => {
    reads++;
    if (reads === 2) return route.fulfill({ status: 503, json: { detail: "Unavailable" } });
    return route.fulfill({ json: { ok: true, sessions: [
      { sessionId: "test-session", name: "Alpha", archivedFileCount: 278, status: reads === 1 ? "deleting" : "delete_failed" },
    ] } });
  });
  await page.goto("/my-sessions");
  await page.getByRole("button", { name: "切换到中文" }).click();
  await page.getByRole("button", { name: "Alpha", exact: true }).click();
  const details = page.getByRole("dialog");
  await expect(details.getByText("删除中", { exact: true })).toBeVisible();
  await expect(details.getByText("已归档文件", { exact: true })).toBeVisible();
  await expect(details.getByText("278", { exact: true })).toBeVisible();
  await expect(page.getByText("暂时无法获取删除进度，正在重试…")).toBeVisible({ timeout: 6000 });
  await expect(details.getByText("删除中", { exact: true })).toBeVisible();
  await expect(details.getByText("删除失败", { exact: true })).toBeVisible({ timeout: 9000 });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "重新删除 Alpha" })).toBeEnabled();
});

test("a gateway timeout reconciles the list and never replays deletion", async ({ page }) => {
  await mockGateway(page);
  let deletes = 0;
  await page.route("**/sessions", (route) => route.fulfill({ json: { ok: true,
    sessions: [{ sessionId: "temporary", name: "Remote", status: deletes ? "deleting" : "running" }],
  } }));
  await page.route("**/sessions/*", (route) => {
    deletes++;
    return route.fulfill({ status: 504, contentType: "text/html", body: "<html><title>504 Gateway Time-out</title></html>" });
  });
  await page.goto("/my-sessions");
  await page.getByRole("button", { name: "Delete Remote" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete session" }).click();
  await expect(page.getByText(/Deletion could not be confirmed/)).toBeVisible();
  await expect(page.getByText("504 Gateway Time-out")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Delete Remote" })).toBeDisabled();
  await expect(page.getByText("Deleting", { exact: true })).toBeVisible();
  expect(deletes).toBe(1);
});

test("removing the last session leaves no phantom agent or model in the user list", async ({ page }) => {
  await mockGateway(page);
  await page.route("**/admin/users", (route) => route.fulfill({ json: { ok: true, users: [{
    userId: 7, email: "empty@example.test", agentCount: 0, sessionCount: 0, initialized: false,
    currentAgentId: null, defaultAgentId: "u7-main", currentModel: "old-default", usage24h: { totalTokens: 0 },
  }] } }));
  await page.goto("/users");
  const row = page.getByRole("row").filter({ hasText: "empty@example.test" });
  await expect(row).toBeVisible();
  await expect(row).not.toContainText("u7-main");
  await expect(row).not.toContainText("old-default");
  await expect(row.getByRole("cell", { name: "—", exact: true }).first()).toBeVisible();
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
