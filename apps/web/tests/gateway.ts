import type { Page } from "@playwright/test";

const usage = { requestCount: 0, okCount: 0, errorCount: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 };
const now = Date.now();
const identity = { userId: 42, email: "operator@example.test", isAdmin: true, createdAtMs: now, updatedAtMs: now };
const agent = { agentId: "agent-a", shortName: "Demo agent", provisioningState: "ready", isOwner: true, isDefault: true };
const secondaryAgent = { ...agent, agentId: "agent-b", shortName: "Second agent", isDefault: false, model: "model-b" };
const sharedAgent = { ...secondaryAgent, agentId: "agent-shared", shortName: "Shared agent", isOwner: false };
const session = { sessionId: "session-a", name: "Demo session", status: "running", agentId: agent.agentId };
const summary = { ...identity, privateChatKey: "", agentCount: 1, sessionCount: 1, defaultAgentId: agent.agentId,
  channelCount: 0, customChannelCount: 0, readyChannelCount: 0, usage24h: usage, usageTotal: usage, initialized: true, banned: false };
const member = {
  ...summary, userId: 73, email: "member@example.test", username: "member", isAdmin: false, privateChatKey: "7300",
  telegramProfile: { userId: 7300, username: "member_tg" }, currentModel: "model-b", currentAgentId: "member-main",
  currentChannelId: "provider-b", channelCount: 2, readyChannelCount: 1, usage24h: { ...usage, totalTokens: 1450 },
};
const counts = { apiKeys: 1, agents: 1, sessions: 1 };
const key = { keyId: "key-a", name: "Demo key", active: true, tokenPreview: "demo…" };
const channels: { ok: boolean; userId: number; channels: { channelId: string; name: string; baseUrl: string; hasApiKey: boolean; ready: boolean }[] } = {
  ok: true, userId: 42, channels: [],
};

export async function mockGateway(page: Page, opts: { admin?: boolean; signedIn?: boolean; registration?: boolean; webgl?: boolean; extraUsers?: number; extraUserEmails?: Record<number, string> } = {}) {
  const { admin = true, signedIn = true, registration = false, webgl = true, extraUsers = 0, extraUserEmails = {} } = opts;
  const user = { ...identity, isAdmin: admin };
  const requests: { path: string; method: string; body: unknown }[] = [];
  const unknown: string[] = [];
  let keys = [key];
  let shares: number[] = [];
  let providerResponse = channels;
  let adminAgents = [agent, secondaryAgent, sharedAgent];
  let users = [summary, member, ...Array.from({ length: extraUsers }, (_, index) => ({
    ...summary, userId: 100 + index, email: extraUserEmails[index] ?? `page-user-${index + 1}@example.test`, isAdmin: false,
  }))];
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
  const apiRoutes = /^https?:\/\/[^/]+\/(?:(?:auth|me|admin|api|sessions)(?:[/?]|$)|(?:healthz|readyz|host-agents|host-agent\/enroll-token)(?:\?|$))/;
  await page.route(apiRoutes, async (route) => {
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
      case "/me/developer-keys": return respond({ ok: true, userId: 42, keys, counts, limits: {} });
      case "/me/developer-keys/key-a":
        keys = [];
        return respond({ ok: true, userId: 42, keys, counts, limits: {} });
      case "/me/channels":
        if (method === "POST") {
          const channel = { channelId: "provider-a", name: body.name, baseUrl: body.baseUrl, hasApiKey: true, ready: true, canSetKey: true, canDelete: true };
          providerResponse = { ...channels, channels: [channel] };
          return respond({ ...providerResponse, channel });
        }
        return respond(providerResponse);
      case "/me/channels/provider-a":
        providerResponse = channels;
        return respond(providerResponse);
      case "/me/agents/agent-a/shares":
        shares = [73];
        return respond({ ok: true, userId: 42, agents: [{ ...agent, allowedUserIds: shares }], counts, limits: {},
          sharedUsersById: { "73": { userId: 73, email: "member@example.test" } }, sharedUser: { userId: 73, email: "member@example.test" } });
      case "/me/agents": return respond({ ok: true, userId: 42, agents: [{ ...agent, allowedUserIds: shares }, secondaryAgent], counts, limits: {} });
      case "/me/telegram-link": return respond({ ok: true, userId: 42, linked: false });
      case "/me/usage":
      case "/admin/usage": return respond({ ok: true, summary: usage, filters: { limit: 10 }, events: [] });
      case "/admin/users": return respond({ ok: true, users });
      case "/admin/users/42": return respond({ ok: true, user: users.find((entry) => entry.userId === 42), agents: adminAgents, channels, recentUsage: [], availableModels: ["model-a", "model-b"] });
      case "/admin/users/42/agents/agent-a":
      case "/admin/users/42/agents/agent-b":
        if (method === "DELETE") {
          const agentId = path.split("/").at(-1);
          adminAgents = adminAgents.filter((entry) => entry.agentId !== agentId);
          users = users.map((entry) => entry.userId === 42 ? {
            ...entry,
            agentCount: adminAgents.length,
            currentAgentId: adminAgents[0]?.agentId,
            initialized: adminAgents.some((item) => item.isDefault),
          } : entry);
          return respond({ ok: true, deletedAgentId: agentId, agents: adminAgents });
        }
        return respond({ detail: "Method not allowed" }, 405);
      case "/admin/users/7301/bootstrap":
        users = [{ ...summary, userId: 7301, email: "new@example.test", isAdmin: false }, ...users];
        return respond({ ok: true });
      case "/admin/users/73/ban": {
        const banned = body.banned === true;
        users = users.map((entry) => entry.userId === 73 ? { ...entry, banned } : entry);
        return respond({ ok: true, banned });
      }
      case "/admin/users/73":
        if (method === "DELETE") {
          users = users.filter((user) => user.userId !== 73);
          return respond({ ok: true, deletedUserId: 73, deletedAgentIds: [] });
        }
        return respond({ ok: true, user: users.find((entry) => entry.userId === 73), agents: [], channels: { ...channels, userId: 73 }, recentUsage: [], availableModels: ["model-b"] });
      case "/admin/overview": return respond({ ok: true, version: "fixture", totals: { userCount: 1, agentCount: 1, sessionCount: 1, channelCount: 0 }, usage24h: usage, usageTotal: usage });
      case "/admin/settings/gateway-api-access": return respond({ ok: true, gatewayOpenaiDefaultEnabled: true });
      case "/admin/settings/telegram-bot-token": return respond({ ok: true, configured: false, source: "unset", hasStoredToken: false });
      case "/admin/sessions":
      case "/sessions": return respond({ ok: true, sessions: [session] });
      case "/host-agent/enroll-token": return respond({ ok: true, token: "fixture-enroll-token", expiresAtMs: Date.now() + 600_000 });
      case "/host-agents": return respond({ ok: true, hosts: [] });
      case "/api/nodes": return respond({ ok: true, nodes: [
        { nodeId: "node-a", displayName: "Demo node", platform: "Linux", commands: ["system.run"] },
        { nodeId: "node-b", displayName: "Second node", platform: "Darwin", commands: ["system.info"] },
      ] });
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
        : request.method === "argus/input/enqueue" ? { turnId: "turn-a" } : {};
      ws.send(JSON.stringify({ id: request.id, result }));
      if (request.method === "argus/input/enqueue") {
        ws.send(JSON.stringify({ method: "item/agentMessage/delta", params: {
          threadId: "thread-a", turnId: "turn-a",
          delta: "Fixture response\n\n| **Service** | State |\n| --- | --- |\n| Gateway | Healthy |",
        } }));
      }
    });
  });
  return calls;
}
