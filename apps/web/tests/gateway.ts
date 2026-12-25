import type { Page } from "@playwright/test";

const now = Date.now();
const session = { sessionId: "session-a", name: "Demo session", status: "running", containerId: "app-a" };
const identity = { userId: 42, email: "operator@example.test", isAdmin: true, createdAtMs: now, updatedAtMs: now };
export async function mockGateway(page: Page, opts: { admin?: boolean; signedIn?: boolean; registration?: boolean; webgl?: boolean } = {}) {
  const { admin = false, signedIn = true, registration = false, webgl = true } = opts;
  const user = { ...identity, isAdmin: admin };
  const requests: { path: string; method: string; body: unknown }[] = [];
  const unknown: string[] = [];
  await page.addInitScript(({ signedIn, webgl }) => {
    if (!sessionStorage.getItem("test.initialized")) {
      sessionStorage.setItem("test.initialized", "true");
      localStorage.setItem("argus.gateway.wsUrl", `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
      if (signedIn) localStorage.setItem("argus.auth.sessionToken", "fixture");
    }
    Object.defineProperty(navigator, "clipboard", {
      configurable: true, value: { writeText: async (value: string) => { sessionStorage.setItem("test.clipboard", value); } },
    });
    if (!webgl) {
      const getContext = HTMLCanvasElement.prototype.getContext;
      Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
        configurable: true, value(id: string, options: unknown) {
          return id === "webgl2" || id === "webgl" ? null : Reflect.apply(getContext, this, [id, options]);
        },
      });
    }
  }, { signedIn, webgl });

  // Keep the static export and route chunks out of the API interception path.
  await page.route(/^https?:\/\/[^/]+\/(?:auth|sessions)(?:[/?]|$)/, async (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    const body = route.request().postDataJSON();
    requests.push({ path, method, body });
    const respond = (json: object, status = 200) => route.fulfill({ json, status });
    switch (path) {
      case "/auth/status": return respond({ ok: true, hasUsers: true, userCount: 1, allowRegistration: registration, requireInvite: registration });
      case "/auth/me": return respond({ ok: true, user });
      case "/auth/login":
      case "/auth/register": return respond({ ok: true, user, sessionToken: "fixture" });
      case "/auth/logout": return respond({ ok: true });
      case "/sessions": return respond({ ok: true, sessions: [session] });
      case "/healthz":
      case "/readyz": return respond({ ok: true });
      default: unknown.push(`${method} ${path}`); return respond({ error: "Unexpected mock request" }, 404);
    }
  });
  return { requests, unknown };
}

export async function mockWorkbench(page: Page) {
  const calls: string[] = [];
  await page.routeWebSocket(/\/ws(?:\?|$)/, (ws) => {
    ws.send(JSON.stringify({ method: "argus/session", params: { id: "session-a" } }));
    ws.onMessage((wire) => {
      const request = JSON.parse(String(wire));
      if (typeof request.id !== "number") return;
      calls.push(request.method);
      const thread = { id: "thread-a", preview: "Demo thread", turns: [] };
      const result = request.method === "thread/list" ? { data: [thread] }
        : request.method.startsWith("thread/") ? { thread }
        : request.method === "turn/start" ? { turn: { id: "turn-a" } } : {};
      ws.send(JSON.stringify({ id: request.id, result }));
      if (request.method === "turn/start") {
        ws.send(JSON.stringify({ method: "item/agentMessage/delta", params: {
          threadId: "thread-a", turnId: "turn-a",
          delta: "Fixture response\n\n| **Service** | State |\n| --- | --- |\n| Gateway | Healthy |",
        } }));
      }
    });
  });
  return calls;
}
