import { type AdminChannelEntry, type AdminSessionRow, type SessionDeletionResponse, sessionDeletePath } from "@/lib/admin";
import { gatewayFetchJson } from "@/lib/gateway";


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

export interface SelfDeveloperKeysResponse {
  ok: true;
  userId: number;
  keys: DeveloperKeyEntry[];
  issuedKey?: (DeveloperKeyEntry & { token: string }) | null;
}

export interface SelfChannelsResponse {
  ok: true;
  userId: number;
  currentChannelId?: string | null;
  currentChannel?: AdminChannelEntry | null;
  channels: AdminChannelEntry[];
}

export interface SelfSessionsResponse {
  ok?: true;
  sessions: AdminSessionRow[];
}

export function fetchMyChannels(wsUrl: string): Promise<SelfChannelsResponse> {
  return gatewayFetchJson<SelfChannelsResponse>(wsUrl, "/me/channels");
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

export function fetchMySessions(wsUrl: string, signal?: AbortSignal): Promise<SelfSessionsResponse> {
  return gatewayFetchJson<SelfSessionsResponse>(wsUrl, "/sessions", { signal });
}

export function deleteMySession(wsUrl: string, sessionId: string, expectedContainerId?: string): Promise<SessionDeletionResponse> {
  return gatewayFetchJson<SessionDeletionResponse>(wsUrl, sessionDeletePath(sessionId, expectedContainerId), {
    method: "DELETE",
    headers: { Prefer: "respond-async" },
  });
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
