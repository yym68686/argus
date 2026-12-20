import {
  type AdminAgentEntry,
  type AdminChannelEntry,
  type AdminSessionRow,
  type SessionDeletionResponse,
  sessionDeletePath,
  type UsageEventEntry,
  type UsageSummary,
} from "@/lib/admin";
import type { ConsoleUser } from "@/lib/auth";
import { gatewayFetchJson } from "@/lib/gateway";

export interface DeveloperLimits {
  maxApiKeys?: number | null;
  maxAgents?: number | null;
  maxManagedSessions?: number | null;
  apiRequestsPerMinute?: number | null;
  monthlyTokenQuota?: number | null;
}

export interface DeveloperCounts {
  apiKeys: number;
  agents: number;
  sessions: number;
}

export interface DeveloperKeyEntry {
  keyId: string;
  name: string;
  tokenPreview?: string | null;
  createdAtMs?: number | null;
  updatedAtMs?: number | null;
  lastUsedAtMs?: number | null;
  expiresAtMs?: number | null;
  revokedAtMs?: number | null;
  active?: boolean;
}

export interface SelfSharedUser {
  userId: number;
  email?: string | null;
  username?: string | null;
  isAdmin?: boolean;
  createdAtMs?: number | null;
  updatedAtMs?: number | null;
  lastLoginAtMs?: number | null;
}

export interface SelfDeveloperKeysResponse {
  ok: true;
  userId: number;
  keys: DeveloperKeyEntry[];
  limits: DeveloperLimits;
  counts: DeveloperCounts;
  issuedKey?: (DeveloperKeyEntry & { token: string }) | null;
}

export interface SelfAgentsResponse {
  ok: true;
  userId: number;
  agents: AdminAgentEntry[];
  sharedUsersById?: Record<string, SelfSharedUser>;
  agent?: AdminAgentEntry | null;
  sharedUser?: SelfSharedUser | null;
  unsharedUserId?: number | null;
  created?: boolean;
  currentAgentId?: string | null;
  currentSessionId?: string | null;
  currentAgent?: AdminAgentEntry | null;
  currentChannelId?: string | null;
  currentChannel?: AdminChannelEntry | null;
  availableModels?: string[];
  models?: Array<{ id?: string; name?: string }>;
  modelSource?: string | null;
  modelError?: string | null;
  createdMain?: boolean;
  liveModelSynced?: boolean;
  limits: DeveloperLimits;
  counts: DeveloperCounts;
  deletedAgentId?: string | null;
}

export interface SelfAgentConnectionResponse {
  ok: true;
  userId: number;
  agentId: string;
  agent: AdminAgentEntry;
  sessionId: string;
  provider?: string | null;
  createdSession?: boolean;
  model?: string | null;
  currentChannelId?: string | null;
  currentChannel?: AdminChannelEntry | null;
  placement?: Record<string, unknown>;
  gatewayBaseUrl?: string | null;
  ws: {
    path: string;
    url: string;
    sessionId: string;
    requiresBearerToken?: boolean;
  };
  mcp?: {
    path?: string;
    url?: string;
    token?: string | null;
  };
  node?: {
    path?: string;
    url?: string;
    token?: string | null;
  };
  openai?: {
    path?: string;
    url?: string;
    token?: string | null;
  };
}

export interface SelfAgentConnectionOptions {
  wait?: boolean;
  timeoutMs?: number;
}

export interface SelfAgentsOptions {
  bootstrap?: boolean;
}

export interface SelfChannelsResponse {
  ok: true;
  userId: number;
  currentChannelId?: string | null;
  currentChannel?: AdminChannelEntry | null;
  channels: AdminChannelEntry[];
}

export interface SelfTelegramLinkStatusResponse {
  ok: true;
  userId: number;
  linked: boolean;
  link?: {
    telegramUserId: number;
    consoleUserId: number;
    chatKey: string;
    createdAtMs?: number | null;
    updatedAtMs?: number | null;
    profile?: {
      userId: number;
      username?: string | null;
      firstName?: string | null;
      lastName?: string | null;
      displayName?: string | null;
      createdAtMs?: number | null;
      updatedAtMs?: number | null;
    } | null;
  } | null;
  botUsername?: string | null;
}

export interface SelfTelegramLinkIssueResponse extends SelfTelegramLinkStatusResponse {
  token: string;
  startParameter: string;
  botUrl?: string | null;
  expiresAtMs?: number | null;
}

export interface SelfEmailUpdateResponse {
  ok: true;
  user: ConsoleUser;
}

export interface SelfUsageResponse {
  ok: true;
  user: ConsoleUser;
  filters: {
    userId: number;
    agentId?: string | null;
    sessionId?: string | null;
    channelId?: string | null;
    sinceMs?: number | null;
    limit: number;
  };
  summary: UsageSummary;
  events: UsageEventEntry[];
}

export interface SelfSessionsResponse {
  ok?: true;
  sessions: AdminSessionRow[];
}

export function fetchMyChannels(wsUrl: string): Promise<SelfChannelsResponse> {
  return gatewayFetchJson<SelfChannelsResponse>(wsUrl, "/me/channels");
}

export function fetchMyTelegramLinkStatus(wsUrl: string): Promise<SelfTelegramLinkStatusResponse> {
  return gatewayFetchJson<SelfTelegramLinkStatusResponse>(wsUrl, "/me/telegram-link");
}

export function createMyTelegramLink(wsUrl: string): Promise<SelfTelegramLinkIssueResponse> {
  return gatewayFetchJson<SelfTelegramLinkIssueResponse>(wsUrl, "/me/telegram-link", {
    method: "POST",
  });
}

export function updateMyEmail(wsUrl: string, body: { email: string }): Promise<SelfEmailUpdateResponse> {
  return gatewayFetchJson<SelfEmailUpdateResponse>(wsUrl, "/me/email", {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export function fetchMyDeveloperKeys(wsUrl: string): Promise<SelfDeveloperKeysResponse> {
  return gatewayFetchJson<SelfDeveloperKeysResponse>(wsUrl, "/me/developer-keys");
}

export function createMyDeveloperKey(
  wsUrl: string,
  body: { name: string }
): Promise<SelfDeveloperKeysResponse> {
  return gatewayFetchJson<SelfDeveloperKeysResponse>(wsUrl, "/me/developer-keys", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function revokeMyDeveloperKey(wsUrl: string, keyId: string): Promise<SelfDeveloperKeysResponse> {
  return gatewayFetchJson<SelfDeveloperKeysResponse>(wsUrl, `/me/developer-keys/${encodeURIComponent(keyId)}`, {
    method: "DELETE",
  });
}

export function fetchMyAgents(wsUrl: string, options?: SelfAgentsOptions): Promise<SelfAgentsResponse> {
  const query = new URLSearchParams();
  if (options?.bootstrap === false) {
    query.set("bootstrap", "false");
  }
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return gatewayFetchJson<SelfAgentsResponse>(wsUrl, `/me/agents${suffix}`);
}

export function fetchMySessions(wsUrl: string, signal?: AbortSignal): Promise<SelfSessionsResponse> {
  return gatewayFetchJson<SelfSessionsResponse>(wsUrl, "/sessions", { signal });
}

export function deleteMySession(wsUrl: string, sessionId: string, expectedContainerId?: string): Promise<SessionDeletionResponse> {
  return gatewayFetchJson<SessionDeletionResponse>(wsUrl, sessionDeletePath(sessionId, expectedContainerId), {
    method: "DELETE",
  });
}

export function createMyAgent(
  wsUrl: string,
  body: { name: string }
): Promise<SelfAgentsResponse> {
  return gatewayFetchJson<SelfAgentsResponse>(wsUrl, "/me/agents", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function activateMyAgent(wsUrl: string, agentId: string): Promise<SelfAgentsResponse> {
  return gatewayFetchJson<SelfAgentsResponse>(wsUrl, `/me/agents/${encodeURIComponent(agentId)}/use`, {
    method: "POST",
  });
}

export function renameMyAgent(
  wsUrl: string,
  agentId: string,
  body: { name: string }
): Promise<SelfAgentsResponse> {
  return gatewayFetchJson<SelfAgentsResponse>(wsUrl, `/me/agents/${encodeURIComponent(agentId)}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

export function deleteMyAgent(wsUrl: string, agentId: string): Promise<SelfAgentsResponse> {
  return gatewayFetchJson<SelfAgentsResponse>(wsUrl, `/me/agents/${encodeURIComponent(agentId)}`, {
    method: "DELETE",
  });
}

export function shareMyAgent(
  wsUrl: string,
  agentId: string,
  body: { account: string }
): Promise<SelfAgentsResponse> {
  return gatewayFetchJson<SelfAgentsResponse>(wsUrl, `/me/agents/${encodeURIComponent(agentId)}/shares`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function unshareMyAgent(
  wsUrl: string,
  agentId: string,
  targetUserId: number
): Promise<SelfAgentsResponse> {
  return gatewayFetchJson<SelfAgentsResponse>(
    wsUrl,
    `/me/agents/${encodeURIComponent(agentId)}/shares/${encodeURIComponent(String(targetUserId))}`,
    {
      method: "DELETE",
    }
  );
}

export function setMyAgentModel(
  wsUrl: string,
  agentId: string,
  body: { model: string }
): Promise<SelfAgentsResponse> {
  return gatewayFetchJson<SelfAgentsResponse>(wsUrl, `/me/agents/${encodeURIComponent(agentId)}/model`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export function retryMyAgent(wsUrl: string, agentId: string): Promise<SelfAgentsResponse> {
  return gatewayFetchJson<SelfAgentsResponse>(wsUrl, `/me/agents/${encodeURIComponent(agentId)}/retry`, {
    method: "POST",
  });
}

export function fetchMyAgentConnection(
  wsUrl: string,
  agentId: string,
  options?: SelfAgentConnectionOptions,
): Promise<SelfAgentConnectionResponse> {
  const query = new URLSearchParams();
  if (options?.wait) {
    query.set("wait", "true");
  }
  if (typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs)) {
    query.set("timeoutMs", String(Math.max(0, Math.trunc(options.timeoutMs))));
  }
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return gatewayFetchJson<SelfAgentConnectionResponse>(wsUrl, `/me/agents/${encodeURIComponent(agentId)}/connection${suffix}`);
}

export function createMyChannel(
  wsUrl: string,
  body: { name: string; baseUrl: string; apiKey: string }
): Promise<SelfChannelsResponse & { channel?: AdminChannelEntry | null }> {
  return gatewayFetchJson<SelfChannelsResponse & { channel?: AdminChannelEntry | null }>(wsUrl, "/me/channels", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function renameMyChannel(
  wsUrl: string,
  channelId: string,
  body: { name: string }
): Promise<SelfChannelsResponse & { channel?: AdminChannelEntry | null }> {
  return gatewayFetchJson<SelfChannelsResponse & { channel?: AdminChannelEntry | null }>(
    wsUrl,
    `/me/channels/${encodeURIComponent(channelId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(body),
    }
  );
}

export function deleteMyChannel(
  wsUrl: string,
  channelId: string
): Promise<SelfChannelsResponse & { deletedChannelId?: string | null }> {
  return gatewayFetchJson<SelfChannelsResponse & { deletedChannelId?: string | null }>(
    wsUrl,
    `/me/channels/${encodeURIComponent(channelId)}`,
    {
      method: "DELETE",
    }
  );
}

export function selectMyChannel(wsUrl: string, channelId: string): Promise<SelfChannelsResponse> {
  return gatewayFetchJson<SelfChannelsResponse>(wsUrl, `/me/channels/${encodeURIComponent(channelId)}/select`, {
    method: "POST",
  });
}

export function setMyChannelKey(
  wsUrl: string,
  channelId: string,
  body: { apiKey: string }
): Promise<SelfChannelsResponse & { channelId?: string | null; channel?: AdminChannelEntry | null }> {
  return gatewayFetchJson<SelfChannelsResponse & { channelId?: string | null; channel?: AdminChannelEntry | null }>(
    wsUrl,
    `/me/channels/${encodeURIComponent(channelId)}/key`,
    {
      method: "PUT",
      body: JSON.stringify(body),
    }
  );
}

export function clearMyChannelKey(
  wsUrl: string,
  channelId: string
): Promise<SelfChannelsResponse & { channelId?: string | null; channel?: AdminChannelEntry | null }> {
  return gatewayFetchJson<SelfChannelsResponse & { channelId?: string | null; channel?: AdminChannelEntry | null }>(
    wsUrl,
    `/me/channels/${encodeURIComponent(channelId)}/key`,
    {
      method: "DELETE",
    }
  );
}

export function fetchMyUsage(wsUrl: string, query?: URLSearchParams): Promise<SelfUsageResponse> {
  const suffix = query && query.toString() ? `?${query.toString()}` : "";
  return gatewayFetchJson<SelfUsageResponse>(wsUrl, `/me/usage${suffix}`);
}
