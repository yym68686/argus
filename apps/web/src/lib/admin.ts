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

export interface AdminDeveloperLimits {
  maxApiKeys?: number | null;
  maxAgents?: number | null;
  defaultMaxAgents?: number | null;
  maxAgentsOverride?: number | null;
  maxManagedSessions?: number | null;
  apiRequestsPerMinute?: number | null;
  monthlyTokenQuota?: number | null;
}

export interface AdminDeveloperCounts {
  apiKeys: number;
  agents: number;
  sessions: number;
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
  canSetKey?: boolean;
  canClearKey?: boolean;
  websiteUrl?: string | null;
}

export interface AdminAgentEntry {
  agentId: string;
  sessionId?: string | null;
  workspaceHostPath?: string | null;
  createdAtMs?: number;
  ownerUserId?: number | null;
  shortName?: string | null;
  allowedUserIds?: number[];
  model?: string | null;
  isOwner?: boolean;
  isDefault?: boolean;
  provisioningState?: string | null;
  provisioningError?: string | null;
  provisioningUpdatedAtMs?: number | null;
  lastReadyAtMs?: number | null;
  retryCount?: number | null;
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

export interface AdminUserSummary {
  userId: number;
  email?: string | null;
  username?: string | null;
  telegramProfile?: AdminTelegramProfile | null;
  privateChatKey: string;
  agentCount: number;
  sessionCount: number;
  defaultAgentId: string | null;
  currentAgentId?: string | null;
  currentSessionId?: string | null;
  currentModel?: string | null;
  currentChannelId?: string | null;
  currentChannel?: AdminChannelEntry | null;
  channelCount: number;
  customChannelCount: number;
  readyChannelCount: number;
  lastActiveMs?: number | null;
  usage24h: UsageSummary;
  usageTotal: UsageSummary;
  limits?: AdminDeveloperLimits | null;
  counts?: AdminDeveloperCounts | null;
  initialized: boolean;
  banned: boolean;
}

export interface AdminOverviewResponse {
  ok: true;
  version: string;
  totals: {
    userCount: number;
    agentCount: number;
    sessionCount: number;
    channelCount: number;
  };
  usage24h: UsageSummary;
  usageTotal: UsageSummary;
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
}

export interface AdminUserDetailResponse {
  ok: true;
  user: AdminUserSummary;
  agents: AdminAgentEntry[];
  channels: {
    ok: true;
    userId: number;
    currentChannelId?: string | null;
    currentChannel?: AdminChannelEntry | null;
    channels: AdminChannelEntry[];
  };
  availableModels?: string[];
  models?: Array<{ id?: string; name?: string }>;
  modelSource?: string | null;
  modelError?: string | null;
  recentUsage: UsageEventEntry[];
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

export interface AdminSessionRow {
  sessionId?: string;
  archivedFileCount?: number;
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

export interface HostAgentEnrollTokenResponse {
  ok: true;
  token: string;
  tokenId: string;
  hostIdHint?: string | null;
  scopeType?: string | null;
  scopeId?: string | null;
  workspaceBasePath?: string | null;
  expiresAtMs?: number | null;
  command?: string | null;
}

export interface HostAgentSummary {
  hostId: string;
  displayName?: string | null;
  platform?: string | null;
  version?: string | null;
  tokenPreview?: string | null;
  claimed?: boolean;
  connected?: boolean;
  online?: boolean;
  runtimeConnected?: boolean;
  controlConnected?: boolean;
  nodeConnected?: boolean;
  workspaceBasePath?: string | null;
  codexProfileMode?: string | null;
  createdAtMs?: number | null;
  updatedAtMs?: number | null;
  claimedAtMs?: number | null;
  revokedAtMs?: number | null;
  lastConnectedAtMs?: number | null;
  lastSeenAtMs?: number | null;
  lastDisconnectedAtMs?: number | null;
}

export interface HostAgentListResponse {
  hosts: HostAgentSummary[];
}

export async function fetchAdminOverview(wsUrl: string): Promise<AdminOverviewResponse> {
  return gatewayFetchJson<AdminOverviewResponse>(wsUrl, "/admin/overview");
}

export async function fetchAdminUsers(wsUrl: string): Promise<AdminUsersResponse> {
  return gatewayFetchJson<AdminUsersResponse>(wsUrl, "/admin/users");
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

export async function updateTelegramBotTokenSettings(
  wsUrl: string,
  token: string | null,
): Promise<TelegramBotTokenSettingsResponse> {
  return gatewayFetchJson<TelegramBotTokenSettingsResponse>(wsUrl, "/admin/settings/telegram-bot-token", {
    method: "PUT",
    body: JSON.stringify({ token }),
  });
}

export async function fetchAdminUserDetail(wsUrl: string, userId: number): Promise<AdminUserDetailResponse> {
  return gatewayFetchJson<AdminUserDetailResponse>(wsUrl, `/admin/users/${encodeURIComponent(String(userId))}`);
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
  limits: { maxAgents: number | null },
): Promise<{ ok: true; user: AdminUserSummary }> {
  return gatewayFetchJson<{ ok: true; user: AdminUserSummary }>(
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
    },
  );
}

export async function issueHostAgentEnrollToken(
  wsUrl: string,
  body: {
    ttlSec?: number;
    hostId?: string;
    hostIdHint?: string;
    scopeType?: string;
    scopeId?: string;
    workspaceBasePath?: string;
  }
): Promise<HostAgentEnrollTokenResponse> {
  return gatewayFetchJson<HostAgentEnrollTokenResponse>(wsUrl, "/host-agent/enroll-token", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function fetchHostAgents(wsUrl: string): Promise<HostAgentListResponse> {
  return gatewayFetchJson<HostAgentListResponse>(wsUrl, "/host-agents");
}
