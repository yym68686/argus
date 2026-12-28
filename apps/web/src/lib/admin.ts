import { gatewayFetchJson } from "@/lib/gateway";

export interface UsageSummary {
  requestCount: number;
  okCount: number;
  errorCount: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  estimatedCostUsd?: number | null;
  firstAtMs?: number | null;
  lastAtMs?: number | null;
}

export interface AdminChannelEntry {
  channelId: string;
  name: string;
  kind?: string | null;
  builtinKind?: string | null;
  isBuiltin?: boolean;
  selected?: boolean;
  baseUrl?: string | null;
  responsesUrl?: string | null;
  modelsUrl?: string | null;
  hasApiKey?: boolean;
  apiKeyMasked?: string | null;
  enabledForUser?: boolean;
  disabledByAdmin?: boolean;
  canAdminToggleAccess?: boolean;
  accessMode?: "inherit" | "allow" | "deny" | null;
  accessSource?: string | null;
  gatewayOpenaiDefaultEnabled?: boolean;
  ready?: boolean;
  reason?: string | null;
  canRename?: boolean;
  canDelete?: boolean;
  oauthConnected?: boolean;
  canSetKey?: boolean;
  canClearKey?: boolean;
  websiteUrl?: string | null;
}

export function providerStatus(channel: AdminChannelEntry): { label: string; tone: "success" | "warning" | "default" } {
  if (channel.ready) return { label: "Ready", tone: "success" };
  if (channel.disabledByAdmin) return { label: "Disabled", tone: "default" };
  if (channel.channelId === "0-0.pro") return { label: "Sign in required", tone: "warning" };
  if (!channel.hasApiKey && channel.canSetKey) return { label: "Needs key", tone: "warning" };
  return { label: "Pending", tone: "warning" };
}

export interface UserChannelsResponse {
  ok: true;
  userId: number;
  currentChannelId?: string | null;
  currentChannel?: AdminChannelEntry | null;
  channels: AdminChannelEntry[];
}

export interface AdminTelegramProfile {
  userId: number;
  username?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  displayName?: string | null;
  createdAtMs?: number | null;
  updatedAtMs?: number | null;
}

export interface ResourceReadings {
  resourceUsage?: { diskBytes?: number; cpuMillicores?: number; memoryBytes?: number };
  resourceSamples?: Partial<Record<"diskBytes" | "cpuMillicores" | "memoryBytes", number>>;
}

export interface AdminUserSummary extends ResourceReadings {
  userId: number;
  email?: string | null;
  username?: string | null;
  telegramProfile?: AdminTelegramProfile | null;
  isAdmin: boolean;
  banned: boolean;
  sessionCount: number | null;
  lastLoginAtMs?: number | null;
  maxSessions: number | null;
  defaultMaxSessions: number | null;
  usage24h: UsageSummary;
  gatewayAccess: "inherit" | "allow" | "deny";
  developerApiKeyCount: number;
}

export interface ModelSettings {
  order: string[];
  defaultModel: string | null;
}

export interface AdminOverviewResponse {
  ok: true;
  version: string;
  modelSettings?: ModelSettings;
  modelSources?: { id: string; name: string }[];
  totals: {
    userCount: number;
    sessionCount: number | null;
    channelCount: number;
  };
  usage24h: UsageSummary;

}

export interface GatewayApiAccessSettingsResponse {
  ok: true;
  gatewayOpenaiDefaultEnabled: boolean;
  gatewayOpenaiDefaultSource?: "admin" | "env" | "stored" | "default" | string;
  allowOverrideCount?: number;
  denyOverrideCount?: number;
  gatewayOpenaiConfigured?: boolean;
  gatewayOpenaiApiKeySource?: "stored" | "env" | "unset" | string;
  gatewayOpenaiApiKeyMasked?: string | null;
  hasStoredGatewayOpenaiApiKey?: boolean;
  storedGatewayOpenaiApiKeyMasked?: string | null;
  envGatewayOpenaiApiKeyMasked?: string | null;
  storedGatewayOpenaiApiKeyReadable?: boolean;
  gatewayOpenaiApiKeyError?: string | null;
  gatewayOpenaiBaseUrl?: string | null;
  gatewayOpenaiBaseUrlSource?: "stored" | "env" | "default" | string;
  hasStoredGatewayOpenaiBaseUrl?: boolean;
  storedGatewayOpenaiBaseUrl?: string | null;
  envGatewayOpenaiBaseUrl?: string | null;
  gatewayOpenaiResponsesUrl?: string | null;
  gatewayOpenaiModelsUrl?: string | null;
}

export interface TelegramBotTokenSettingsResponse {
  ok: true;
  configured: boolean;
  source: "stored" | "env" | "unset" | string;
  hasStoredToken: boolean;
  tokenMasked?: string | null;
  storedTokenMasked?: string | null;
  envTokenMasked?: string | null;
  storedTokenReadable?: boolean;
  error?: string | null;
}

export interface AdminUsersResponse {
  ok: true;
  users: AdminUserSummary[];
  sessionTotals?: (ResourceReadings & { sessionCount: number }) | null;
}

export interface UsageEventEntry {
  createdAtMs: number;
  sessionId?: string | null;
  agentId?: string | null;
  ownerUserId?: number | null;
  channelId?: string | null;
  channelName?: string | null;
  model?: string | null;
  requestedModel?: string | null;
  provider?: string | null;
  upstreamUrl?: string | null;
  responseId?: string | null;
  status?: string | null;
  error?: string | null;
  requestStream?: boolean;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  estimatedCostUsd?: number | null;
}

export interface AdminUsageResponse {
  ok: true;
  filters: {
    userId?: number | null;
    agentId?: string | null;
    sessionId?: string | null;
    channelId?: string | null;
    sinceMs?: number | null;
    limit: number;
  };
  summary: UsageSummary;
  events: UsageEventEntry[];
}

export interface AdminSessionRow extends ResourceReadings {
  sessionId?: string;
  containerId?: string;
  name?: string;
  status?: string;
  provider?: string | null;
  ownerUserId?: number | null;
  agentId?: string | null;
}

export interface SessionDeletionResponse {
  ok: true;
  sessionId: string;
  status?: "deleting";
}

export interface AdminSessionsResponse {
  ok: true;
  sessions: AdminSessionRow[];
}

export async function fetchAdminOverview(wsUrl: string): Promise<AdminOverviewResponse> {
  return gatewayFetchJson<AdminOverviewResponse>(wsUrl, "/admin/overview");
}

export async function fetchAdminUsers(wsUrl: string, includeResources = true): Promise<AdminUsersResponse> {
  return gatewayFetchJson<AdminUsersResponse>(wsUrl, includeResources ? "/admin/users" : "/admin/users?includeResources=false");
}

export async function fetchGatewayApiAccessSettings(wsUrl: string): Promise<GatewayApiAccessSettingsResponse> {
  return gatewayFetchJson<GatewayApiAccessSettingsResponse>(wsUrl, "/admin/settings/gateway-api-access");
}

export async function updateGatewayApiAccessSettings(
  wsUrl: string,
  enabled: boolean,
): Promise<GatewayApiAccessSettingsResponse> {
  return updateGatewayApiSettings(wsUrl, { enabled });
}

export async function updateGatewayApiSettings(
  wsUrl: string,
  body: { enabled?: boolean; apiKey?: string | null; baseUrl?: string | null },
): Promise<GatewayApiAccessSettingsResponse> {
  return gatewayFetchJson<GatewayApiAccessSettingsResponse>(wsUrl, "/admin/settings/gateway-api-access", {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export async function fetchTelegramBotTokenSettings(wsUrl: string): Promise<TelegramBotTokenSettingsResponse> {
  return gatewayFetchJson<TelegramBotTokenSettingsResponse>(wsUrl, "/admin/settings/telegram-bot-token");
}

export async function updateAdminUserBan(
  wsUrl: string,
  userId: number,
  banned: boolean,
): Promise<{ ok: true; banned: boolean }> {
  return gatewayFetchJson(wsUrl, `/admin/users/${userId}/ban`, {
    method: "PUT",
    body: JSON.stringify({ banned }),
  });
}

export async function updateAdminUserLimits(
  wsUrl: string,
  userId: number,
  limits: { maxSessions: number | null },
): Promise<{ ok: true; maxSessions: number | null }> {
  return gatewayFetchJson<{ ok: true; maxSessions: number | null }>(
    wsUrl,
    `/admin/users/${encodeURIComponent(String(userId))}/limits`,
    {
      method: "PATCH",
      body: JSON.stringify(limits),
    },
  );
}

export async function fetchAdminUsage(wsUrl: string, query?: URLSearchParams): Promise<AdminUsageResponse> {
  const suffix = query && query.toString() ? `?${query.toString()}` : "";
  return gatewayFetchJson<AdminUsageResponse>(wsUrl, `/admin/usage${suffix}`);
}

export async function fetchAdminSessions(wsUrl: string, signal?: AbortSignal): Promise<AdminSessionsResponse> {
  return gatewayFetchJson<AdminSessionsResponse>(wsUrl, "/admin/sessions", { signal });
}

export function fetchSessionDeletions(wsUrl: string, admin: boolean, signal: AbortSignal) {
  const path = admin ? "/admin/sessions" : "/sessions";
  return gatewayFetchJson<{ sessions: AdminSessionRow[] }>(wsUrl, path + "?deletionsOnly=true", { signal });
}

export function sessionDeletePath(sessionId: string, expectedContainerId?: string): string {
  const path = `/sessions/${encodeURIComponent(sessionId)}`;
  return expectedContainerId ? `${path}?expectedContainerId=${encodeURIComponent(expectedContainerId)}` : path;
}

export async function deleteAdminSession(
  wsUrl: string,
  sessionId: string,
  expectedContainerId?: string,
): Promise<SessionDeletionResponse> {
  return gatewayFetchJson<SessionDeletionResponse>(
    wsUrl,
    `/admin${sessionDeletePath(sessionId, expectedContainerId)}`,
    {
      method: "DELETE",
      headers: { Prefer: "respond-async" },
    },
  );
}
