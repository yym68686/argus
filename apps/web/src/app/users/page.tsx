"use client";

import React from "react";
import { Bot, Ellipsis, KeyRound, Pencil, Plus, RadioTower, RefreshCw, RotateCcw, SlidersHorizontal, Trash2, UserRound, UserRoundCheck } from "lucide-react";
import { toast } from "@/components/argus-ui/notifications";

import { useConfirmDialog } from "@/components/confirm-dialog";
import { useAuth } from "@/components/admin-gate";
import { Badge, EmptyState, Fact, InlineError, ContentSection, RecordField, Skeleton } from "@/components/console-primitives";
import { ConsoleShell } from "@/components/console-shell";
import { Button, Input, Select } from "@/components/argus-ui/controls";
import { FormDialog } from "@/components/argus-ui/form-dialog";
import { Disclosure } from "@/components/argus-ui/disclosure";
import {
  GlassMenu, GlassMenuContent, GlassMenuItem, GlassMenuSeparator, GlassMenuTrigger,
} from "@/components/liquid-glass/glass-menu";
import {
  type AdminAgentEntry,
  type AdminChannelEntry,
  type AdminUserDetailResponse,
  type AdminUserSummary,
  fetchAdminUserDetail,
  fetchAdminUsers,
  updateAdminUserLimits,
} from "@/lib/admin";
import { formatCompact, formatInt, formatRelative, formatWhen } from "@/lib/format";
import { cn } from "@/lib/utils";
import { gatewayFetchJson, useGatewayWsUrlState } from "@/lib/gateway";

function agentProvisioningState(agent: Pick<AdminAgentEntry, "provisioningState">): "pending" | "ready" | "failed" {
  const normalized = String(agent.provisioningState || "").trim().toLowerCase();
  if (normalized === "pending" || normalized === "failed") return normalized;
  return "ready";
}

function agentProvisioningTone(agent: Pick<AdminAgentEntry, "provisioningState">): "warning" | "success" | "default" {
  const state = agentProvisioningState(agent);
  if (state === "pending") return "warning";
  if (state === "failed") return "default";
  return "success";
}

function agentProvisioningLabel(agent: Pick<AdminAgentEntry, "provisioningState">): string {
  const state = agentProvisioningState(agent);
  if (state === "pending") return "provisioning";
  if (state === "failed") return "failed";
  return "ready";
}

function agentMutationToast(agent: AdminAgentEntry | null | undefined, created?: boolean, fallback = "Agent updated"): string {
  if (!agent) return fallback;
  const state = agentProvisioningState(agent);
  if (state === "pending") return "Agent provisioning started";
  if (state === "failed") return "Agent provisioning failed";
  return created === false ? "Agent already exists" : fallback;
}

function formatTelegramIdentity(profile: AdminUserSummary["telegramProfile"] | null | undefined): string | null {
  if (!profile) return null;
  const parts: string[] = [];
  if (typeof profile.userId === "number" && Number.isFinite(profile.userId) && profile.userId > 0) {
    parts.push(`TG ${profile.userId}`);
  }
  if (profile.username) {
    parts.push(`@${profile.username}`);
  } else if (profile.displayName) {
    parts.push(profile.displayName);
  }
  return parts.length ? parts.join(" · ") : null;
}

function userPrimaryLabel(user: Pick<AdminUserSummary, "userId" | "email" | "username" | "telegramProfile" | "privateChatKey">): string {
  const email = user.email?.trim();
  if (email) return email;
  const username = user.username?.trim();
  if (username) return username;
  const telegramIdentity = formatTelegramIdentity(user.telegramProfile);
  if (telegramIdentity) return telegramIdentity;
  const privateChatKey = String(user.privateChatKey || "").trim();
  if (privateChatKey) return `Private chat ${privateChatKey}`;
  return `ID ${user.userId}`;
}

function userIdentitySubtitle(user: Pick<AdminUserSummary, "userId" | "email" | "username" | "telegramProfile" | "privateChatKey" | "currentChannel" | "currentChannelId">): string {
  const primaryLabel = userPrimaryLabel(user);
  const parts: string[] = [];
  if (user.email && user.email !== primaryLabel) parts.push(user.email);
  if (user.username && user.username !== primaryLabel) parts.push(user.username);
  const telegramIdentity = formatTelegramIdentity(user.telegramProfile);
  if (telegramIdentity && telegramIdentity !== primaryLabel) parts.push(telegramIdentity);
  const privateChatLabel = `Private chat ${user.privateChatKey}`;
  if (privateChatLabel !== primaryLabel) parts.push(privateChatLabel);
  parts.push(`current channel ${user.currentChannel?.name || user.currentChannelId || "gateway"}`);
  return parts.join(" · ");
}

function userAgentLimitLabel(user: Pick<AdminUserSummary, "agentCount" | "limits">): string {
  const maxAgents = user.limits?.maxAgents;
  if (typeof maxAgents === "number" && Number.isFinite(maxAgents) && maxAgents > 0) {
    return `${formatInt(user.agentCount)}/${formatInt(maxAgents)}`;
  }
  return formatInt(user.agentCount);
}

function userAgentLimitDetail(user: Pick<AdminUserSummary, "limits">): string {
  const maxAgents = user.limits?.maxAgents;
  if (!(typeof maxAgents === "number" && Number.isFinite(maxAgents) && maxAgents > 0)) return "—";
  return user.limits?.maxAgentsOverride ? `${formatInt(maxAgents)} custom` : `${formatInt(maxAgents)} default`;
}

function userAgentLimitDraft(user: Pick<AdminUserSummary, "limits"> | null | undefined): string {
  const override = user?.limits?.maxAgentsOverride;
  return typeof override === "number" && Number.isFinite(override) && override > 0 ? String(override) : "";
}

export default function UsersPage() {
  const { confirm, confirmDialog } = useConfirmDialog();
  const { user: signedInUser } = useAuth();
  const [wsUrl] = useGatewayWsUrlState();
  const [users, setUsers] = React.useState<AdminUserSummary[]>([]);
  const [usersBusy, setUsersBusy] = React.useState(false);
  const [usersError, setUsersError] = React.useState<string | null>(null);
  const [selectedUserId, setSelectedUserId] = React.useState<number | null>(null);
  const [detail, setDetail] = React.useState<AdminUserDetailResponse | null>(null);
  const [detailBusy, setDetailBusy] = React.useState(false);
  const [detailError, setDetailError] = React.useState<string | null>(null);
  const [bootstrapUserId, setBootstrapUserId] = React.useState("");
  const [agentComposerOpen, setAgentComposerOpen] = React.useState(false);
  const [channelComposerOpen, setChannelComposerOpen] = React.useState(false);
  const [newAgentName, setNewAgentName] = React.useState("");
  const [newChannelName, setNewChannelName] = React.useState("");
  const [newChannelBaseUrl, setNewChannelBaseUrl] = React.useState("");
  const [newChannelApiKey, setNewChannelApiKey] = React.useState("");
  const [agentLimitDraft, setAgentLimitDraft] = React.useState("");
  const [modelDraftByAgent, setModelDraftByAgent] = React.useState<Record<string, string>>({});
  const [agentNameDraftById, setAgentNameDraftById] = React.useState<Record<string, string>>({});
  const [channelNameDraftById, setChannelNameDraftById] = React.useState<Record<string, string>>({});
  const [channelKeyDraftById, setChannelKeyDraftById] = React.useState<Record<string, string>>({});
  const [pendingActions, setPendingActions] = React.useState<Record<string, boolean>>({});
  const detailRegion = React.useRef<HTMLElement>(null);
  const rosterRegion = React.useRef<HTMLDivElement>(null);
  const detailSelection = React.useRef<number | null>(null);
  const detailRequest = React.useRef(0);

  React.useLayoutEffect(() => {
    detailSelection.current = selectedUserId;
    return () => { detailRequest.current += 1; };
  }, [selectedUserId, wsUrl]);

  const refreshUsers = React.useCallback(
    async (opts?: { preserveSelection?: boolean; notify?: boolean }) => {
      setUsersBusy(true);
      setUsersError(null);
      try {
        const response = await fetchAdminUsers(wsUrl);
        const list = response.users ?? [];
        setUsers(list);
        setSelectedUserId((prev) => {
          if (opts?.preserveSelection && prev && list.some((item) => item.userId === prev)) return prev;
          if (prev && list.some((item) => item.userId === prev)) return prev;
          return list[0]?.userId ?? null;
        });
      } catch (error) {
        const message = (error as Error)?.message || String(error);
        setUsersError(message);
        if (opts?.notify) {
          toast.error(message);
        }
      } finally {
        setUsersBusy(false);
      }
    },
    [wsUrl],
  );

  const setPendingAction = React.useCallback((key: string, nextValue: boolean) => {
    setPendingActions((prev) => {
      if (nextValue) {
        return { ...prev, [key]: true };
      }
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const updateUserSummary = React.useCallback((userId: number, updater: (user: AdminUserSummary) => AdminUserSummary) => {
    setUsers((prev) => prev.map((user) => (user.userId === userId ? updater(user) : user)));
  }, []);

  const updateUserDetail = React.useCallback(
    (userId: number, updater: (value: AdminUserDetailResponse) => AdminUserDetailResponse) => {
      setDetail((prev) => {
        if (!prev || prev.user.userId !== userId) return prev;
        return updater(prev);
      });
    },
    [],
  );

  const refreshDetail = React.useCallback(
    async (userId: number | null, opts?: { keepVisible?: boolean }) => {
      if (userId !== detailSelection.current) return;
      const request = ++detailRequest.current;
      if (!userId || userId <= 0) {
        setDetail(null);
        setDetailError(null);
        setDetailBusy(false);
        setAgentLimitDraft("");
        return;
      }
      setDetailBusy(true);
      setDetailError(null);
      if (!opts?.keepVisible) {
        setDetail(null);
      }
      try {
        const response = await fetchAdminUserDetail(wsUrl, userId);
        if (request !== detailRequest.current) return;
        setDetail(response);
        setAgentLimitDraft(userAgentLimitDraft(response.user));
        const availableModels = response.availableModels ?? response.models?.map((item) => item.id || "").filter(Boolean) ?? [];
        const nextDrafts: Record<string, string> = {};
        const nextAgentNames: Record<string, string> = {};
        for (const agent of response.agents ?? []) {
          const current = String(agent.model || "").trim();
          nextDrafts[agent.agentId] = current || availableModels[0] || "";
          nextAgentNames[agent.agentId] = agent.shortName || agent.agentId || "";
        }
        setModelDraftByAgent(nextDrafts);
        setAgentNameDraftById(nextAgentNames);
        setChannelNameDraftById(
          Object.fromEntries((response.channels.channels ?? []).map((channel) => [channel.channelId, channel.name || channel.channelId])),
        );
        setChannelKeyDraftById({});
      } catch (error) {
        if (request === detailRequest.current) {
          setDetailError((error as Error)?.message || String(error));
        }
      } finally {
        if (request === detailRequest.current) setDetailBusy(false);
      }
    },
    [wsUrl],
  );

  const selectUser = React.useCallback(
    (userId: number) => {
      if (selectedUserId === userId) {
        if (detailError) void refreshDetail(userId);
        return;
      }
      setSelectedUserId(userId);
      setAgentComposerOpen(false);
      setChannelComposerOpen(false);
      setNewAgentName("");
      setNewChannelName("");
      setNewChannelBaseUrl("");
      setNewChannelApiKey("");
      setDetailError(null);
      setDetailBusy(true);
      setDetail(null);
    },
    [detailError, refreshDetail, selectedUserId],
  );

  React.useEffect(() => {
    if (!wsUrl.trim()) return;
    const run = async () => {
      await Promise.resolve();
      await refreshUsers({ notify: false });
    };
    void run();
  }, [wsUrl, refreshUsers]);

  React.useEffect(() => {
    const run = async () => {
      await Promise.resolve();
      await refreshDetail(selectedUserId, { keepVisible: false });
    };
    void run();
  }, [selectedUserId, refreshDetail]);

  React.useEffect(() => {
    if (!selectedUserId || !detail?.agents.some((agent) => agentProvisioningState(agent) === "pending")) return;
    const timer = window.setTimeout(() => {
      void Promise.all([
        refreshUsers({ preserveSelection: true }),
        refreshDetail(selectedUserId, { keepVisible: true }),
      ]);
    }, 3000);
    return () => window.clearTimeout(timer);
  }, [detail, refreshDetail, refreshUsers, selectedUserId]);

  async function bootstrapUser(): Promise<void> {
    const value = bootstrapUserId.trim();
    const userId = Number(value);
    if (!Number.isFinite(userId) || userId <= 0) {
      toast.error("Enter a valid Telegram user id");
      return;
    }
    try {
      await gatewayFetchJson(wsUrl, `/admin/users/${encodeURIComponent(String(userId))}/bootstrap`, {
        method: "POST",
      });
      toast.success(`Telegram user ${userId} initialized`);
      setBootstrapUserId("");
      selectUser(userId);
      await refreshUsers({ preserveSelection: true });
    } catch (error) {
      toast.error((error as Error)?.message || String(error));
    }
  }

  async function createAgent(): Promise<void> {
    if (pendingActions["create-agent"]) return;
    if (!selectedUserId) {
      toast.error("Select a user first");
      return;
    }
    if (!newAgentName.trim()) {
      toast.error("Enter an agent name");
      return;
    }
    setPendingAction("create-agent", true);
    try {
      const response = await gatewayFetchJson<{ agent?: AdminAgentEntry | null; created?: boolean }>(
        wsUrl,
        `/admin/users/${selectedUserId}/agents`,
        {
          method: "POST",
          body: JSON.stringify({ name: newAgentName.trim() }),
        },
      );
      toast.success(agentMutationToast(response.agent, response.created, "Agent created"));
      setNewAgentName("");
      setAgentComposerOpen(false);
      await Promise.all([
        refreshUsers({ preserveSelection: true }),
        refreshDetail(selectedUserId, { keepVisible: true }),
      ]);
    } catch (error) {
      toast.error((error as Error)?.message || String(error));
    } finally {
      setPendingAction("create-agent", false);
    }
  }

  async function deleteUser(user: AdminUserSummary, trigger?: HTMLElement): Promise<void> {
    const { userId } = user;
    const actionKey = `user-delete:${userId}`;
    if (userId === signedInUser?.userId || pendingActions[actionKey]) return;
    const label = userPrimaryLabel(user);
    const confirmed = await confirm({
      title: "Delete user?",
      body: `Delete ${label}? This will remove the user's agents, channel settings, Telegram profile, and console sessions.`,
      confirmLabel: "Delete user",
      tone: "destructive",
    }, trigger);
    if (!confirmed) return;

    setPendingAction(actionKey, true);
    try {
      const response = await gatewayFetchJson<{
        deletedUserId: number;
        deletedAgentIds?: string[];
        deletedCustomChannelIds?: string[];
        deletedConsoleSessionIds?: string[];
      }>(wsUrl, `/admin/users/${userId}`, {
        method: "DELETE",
      });
      if (document.activeElement === trigger) rosterRegion.current?.focus({ preventScroll: true });
      setUsers((current) => current.filter((entry) => entry.userId !== userId));
      setSelectedUserId((current) => current === userId ? null : current);
      setDetail((current) => current?.user.userId === userId ? null : current);
      await refreshUsers();
      toast.success(
        `Deleted ${label} (${response.deletedAgentIds?.length ?? 0} agents, ${response.deletedCustomChannelIds?.length ?? 0} custom channels)`,
      );
    } catch (error) {
      toast.error((error as Error)?.message || String(error));
    } finally {
      setPendingAction(actionKey, false);
    }
  }

  async function saveUserAgentLimit(reset = false): Promise<void> {
    if (!selectedUserId) return;
    const actionKey = `user-limits:${selectedUserId}`;
    const rawDraft = agentLimitDraft.trim();
    let nextMaxAgents: number | null = null;
    if (!reset) {
      if (!rawDraft) {
        toast.error("Enter an agent limit or reset to default");
        return;
      }
      const parsed = Number(rawDraft);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        toast.error("Agent limit must be a positive integer");
        return;
      }
      nextMaxAgents = parsed;
    }

    setPendingAction(actionKey, true);
    try {
      const response = await updateAdminUserLimits(wsUrl, selectedUserId, { maxAgents: nextMaxAgents });
      const updatedUser = response.user;
      setUsers((prev) => prev.map((user) => (user.userId === selectedUserId ? updatedUser : user)));
      updateUserDetail(selectedUserId, (current) => ({ ...current, user: updatedUser }));
      setAgentLimitDraft(userAgentLimitDraft(updatedUser));
      toast.success(reset ? "Agent limit reset" : "Agent limit updated");
    } catch (error) {
      toast.error((error as Error)?.message || String(error));
    } finally {
      setPendingAction(actionKey, false);
    }
  }

  async function renameAgent(agent: AdminAgentEntry): Promise<void> {
    if (!selectedUserId) return;
    const nextName = String(agentNameDraftById[agent.agentId] ?? agent.shortName ?? agent.agentId ?? "").trim();
    if (!nextName) {
      toast.error("Enter an agent name");
      return;
    }
    try {
      await gatewayFetchJson(wsUrl, `/admin/users/${selectedUserId}/agents/${encodeURIComponent(agent.agentId)}`, {
        method: "PATCH",
        body: JSON.stringify({ newName: nextName }),
      });
      toast.success("Agent renamed");
      await Promise.all([
        refreshUsers({ preserveSelection: true }),
        refreshDetail(selectedUserId, { keepVisible: true }),
      ]);
    } catch (error) {
      toast.error((error as Error)?.message || String(error));
    }
  }

  async function activateAgent(agent: AdminAgentEntry): Promise<void> {
    if (!selectedUserId) return;
    if (agentProvisioningState(agent) !== "ready") {
      toast.error("Agent is not ready yet");
      return;
    }
    const actionKey = `agent-use:${agent.agentId}`;
    const previousUsers = users;
    const previousDetail = detail;
    const nextModel = modelDraftByAgent[agent.agentId]?.trim() || agent.model || detail?.user.currentModel || null;
    const nextSessionId = agent.sessionId || detail?.user.currentSessionId || null;
    setPendingAction(actionKey, true);
    updateUserSummary(selectedUserId, (user) => ({
      ...user,
      currentAgentId: agent.agentId,
      currentSessionId: nextSessionId,
      currentModel: nextModel,
    }));
    updateUserDetail(selectedUserId, (current) => ({
      ...current,
      user: {
        ...current.user,
        currentAgentId: agent.agentId,
        currentSessionId: nextSessionId,
        currentModel: nextModel,
      },
    }));
    try {
      await gatewayFetchJson(wsUrl, `/admin/users/${selectedUserId}/agents/${encodeURIComponent(agent.agentId)}/use`, {
        method: "POST",
      });
      toast.success("Current agent updated");
      await Promise.all([
        refreshUsers({ preserveSelection: true }),
        refreshDetail(selectedUserId, { keepVisible: true }),
      ]);
    } catch (error) {
      setUsers(previousUsers);
      setDetail(previousDetail);
      toast.error((error as Error)?.message || String(error));
    } finally {
      setPendingAction(actionKey, false);
    }
  }

  async function deleteAgent(agent: AdminAgentEntry): Promise<void> {
    if (!selectedUserId) return;
    const confirmed = await confirm({
      title: "Delete agent?",
      body: `Delete agent ${agent.shortName || agent.agentId}?`,
      confirmLabel: "Delete agent",
      tone: "destructive",
    });
    if (!confirmed) return;
    try {
      await gatewayFetchJson(wsUrl, `/admin/users/${selectedUserId}/agents/${encodeURIComponent(agent.agentId)}`, {
        method: "DELETE",
      });
      toast.success("Agent deleted");
      await Promise.all([
        refreshUsers({ preserveSelection: true }),
        refreshDetail(selectedUserId, { keepVisible: true }),
      ]);
    } catch (error) {
      toast.error((error as Error)?.message || String(error));
    }
  }

  async function retryAgent(agent: AdminAgentEntry): Promise<void> {
    if (!selectedUserId) return;
    try {
      const response = await gatewayFetchJson<{ agent?: AdminAgentEntry | null }>(
        wsUrl,
        `/admin/users/${selectedUserId}/agents/${encodeURIComponent(agent.agentId)}/retry`,
        { method: "POST" },
      );
      toast.success(agentMutationToast(response.agent, true, "Agent provisioning started"));
      await Promise.all([
        refreshUsers({ preserveSelection: true }),
        refreshDetail(selectedUserId, { keepVisible: true }),
      ]);
    } catch (error) {
      toast.error((error as Error)?.message || String(error));
    }
  }

  async function saveAgentModel(agent: AdminAgentEntry): Promise<void> {
    if (!selectedUserId) return;
    const model = modelDraftByAgent[agent.agentId]?.trim();
    if (!model) {
      toast.error("Choose a model");
      return;
    }
    try {
      await gatewayFetchJson(wsUrl, `/admin/users/${selectedUserId}/agents/${encodeURIComponent(agent.agentId)}/model`, {
        method: "POST",
        body: JSON.stringify({ model }),
      });
      toast.success("Model updated");
      await Promise.all([
        refreshUsers({ preserveSelection: true }),
        refreshDetail(selectedUserId, { keepVisible: true }),
      ]);
    } catch (error) {
      toast.error((error as Error)?.message || String(error));
    }
  }

  async function createChannel(): Promise<void> {
    if (pendingActions["create-channel"]) return;
    if (!selectedUserId) {
      toast.error("Select a user first");
      return;
    }
    if (!newChannelName.trim() || !newChannelBaseUrl.trim() || !newChannelApiKey.trim()) {
      toast.error("Name, base URL, and API key are required");
      return;
    }
    setPendingAction("create-channel", true);
    try {
      await gatewayFetchJson(wsUrl, `/admin/users/${selectedUserId}/channels`, {
        method: "POST",
        body: JSON.stringify({
          name: newChannelName.trim(),
          baseUrl: newChannelBaseUrl.trim(),
          apiKey: newChannelApiKey.trim(),
        }),
      });
      toast.success("Channel created");
      setNewChannelName("");
      setNewChannelBaseUrl("");
      setNewChannelApiKey("");
      setChannelComposerOpen(false);
      await Promise.all([
        refreshUsers({ preserveSelection: true }),
        refreshDetail(selectedUserId, { keepVisible: true }),
      ]);
    } catch (error) {
      toast.error((error as Error)?.message || String(error));
    } finally {
      setPendingAction("create-channel", false);
    }
  }

  async function selectChannel(channel: AdminChannelEntry): Promise<void> {
    if (!selectedUserId) return;
    const actionKey = `channel-select:${channel.channelId}`;
    const previousUsers = users;
    const previousDetail = detail;
    setPendingAction(actionKey, true);
    updateUserSummary(selectedUserId, (user) => ({
      ...user,
      currentChannelId: channel.channelId,
      currentChannel: { ...(channel as AdminChannelEntry), selected: true },
    }));
    updateUserDetail(selectedUserId, (current) => ({
      ...current,
      user: {
        ...current.user,
        currentChannelId: channel.channelId,
        currentChannel: { ...(channel as AdminChannelEntry), selected: true },
      },
      channels: {
        ...current.channels,
        currentChannelId: channel.channelId,
        currentChannel: { ...(channel as AdminChannelEntry), selected: true },
        channels: current.channels.channels.map((entry) => ({
          ...entry,
          selected: entry.channelId === channel.channelId,
        })),
      },
    }));
    try {
      await gatewayFetchJson(
        wsUrl,
        `/admin/users/${selectedUserId}/channels/${encodeURIComponent(channel.channelId)}/select`,
        { method: "POST" },
      );
      toast.success("Channel selected");
      await Promise.all([
        refreshUsers({ preserveSelection: true }),
        refreshDetail(selectedUserId, { keepVisible: true }),
      ]);
    } catch (error) {
      setUsers(previousUsers);
      setDetail(previousDetail);
      toast.error((error as Error)?.message || String(error));
    } finally {
      setPendingAction(actionKey, false);
    }
  }

  async function renameChannel(channel: AdminChannelEntry): Promise<void> {
    if (!selectedUserId) return;
    const nextName = String(channelNameDraftById[channel.channelId] ?? channel.name ?? channel.channelId ?? "").trim();
    if (!nextName) {
      toast.error("Enter a channel name");
      return;
    }
    try {
      await gatewayFetchJson(
        wsUrl,
        `/admin/users/${selectedUserId}/channels/${encodeURIComponent(channel.channelId)}`,
        {
          method: "PATCH",
          body: JSON.stringify({ newName: nextName }),
        },
      );
      toast.success("Channel renamed");
      await Promise.all([
        refreshUsers({ preserveSelection: true }),
        refreshDetail(selectedUserId, { keepVisible: true }),
      ]);
    } catch (error) {
      toast.error((error as Error)?.message || String(error));
    }
  }

  async function deleteChannel(channel: AdminChannelEntry): Promise<void> {
    if (!selectedUserId) return;
    const confirmed = await confirm({
      title: "Delete channel?",
      body: `Delete channel ${channel.name || channel.channelId}?`,
      confirmLabel: "Delete channel",
      tone: "destructive",
    });
    if (!confirmed) return;
    try {
      await gatewayFetchJson(
        wsUrl,
        `/admin/users/${selectedUserId}/channels/${encodeURIComponent(channel.channelId)}`,
        { method: "DELETE" },
      );
      toast.success("Channel deleted");
      await Promise.all([
        refreshUsers({ preserveSelection: true }),
        refreshDetail(selectedUserId, { keepVisible: true }),
      ]);
    } catch (error) {
      toast.error((error as Error)?.message || String(error));
    }
  }

  async function setChannelKey(channel: AdminChannelEntry): Promise<void> {
    if (!selectedUserId) return;
    const nextKey = String(channelKeyDraftById[channel.channelId] ?? "").trim();
    if (!nextKey) {
      toast.error("Enter an API key");
      return;
    }
    try {
      await gatewayFetchJson(
        wsUrl,
        `/admin/users/${selectedUserId}/channels/${encodeURIComponent(channel.channelId)}/key`,
        {
          method: "PUT",
          body: JSON.stringify({ apiKey: nextKey.trim() }),
        },
      );
      toast.success("Key updated");
      setChannelKeyDraftById((prev) => ({ ...prev, [channel.channelId]: "" }));
      await Promise.all([
        refreshUsers({ preserveSelection: true }),
        refreshDetail(selectedUserId, { keepVisible: true }),
      ]);
    } catch (error) {
      toast.error((error as Error)?.message || String(error));
    }
  }

  async function clearChannelKey(channel: AdminChannelEntry): Promise<void> {
    if (!selectedUserId) return;
    const confirmed = await confirm({
      title: "Clear API key?",
      body: `Clear API key for ${channel.name || channel.channelId}?`,
      confirmLabel: "Clear key",
      tone: "destructive",
    });
    if (!confirmed) return;
    try {
      await gatewayFetchJson(
        wsUrl,
        `/admin/users/${selectedUserId}/channels/${encodeURIComponent(channel.channelId)}/key`,
        { method: "DELETE" },
      );
      toast.success("Key cleared");
      await Promise.all([
        refreshUsers({ preserveSelection: true }),
        refreshDetail(selectedUserId, { keepVisible: true }),
      ]);
    } catch (error) {
      toast.error((error as Error)?.message || String(error));
    }
  }

  async function setBuiltinChannelAccess(
    channel: AdminChannelEntry,
    mode: "inherit" | "allow" | "deny",
  ): Promise<void> {
    if (!selectedUserId) return;
    const actionKey = `channel-access:${channel.channelId}`;
    setPendingAction(actionKey, true);
    try {
      await gatewayFetchJson(
        wsUrl,
        `/admin/users/${selectedUserId}/channels/${encodeURIComponent(channel.channelId)}/access`,
        {
          method: "PUT",
          body: JSON.stringify({ mode }),
        },
      );
      toast.success(
        mode === "allow"
          ? `${channel.name || channel.channelId} allowed`
          : mode === "deny"
            ? `${channel.name || channel.channelId} denied`
            : `${channel.name || channel.channelId} reset to default`,
      );
      await Promise.all([
        refreshUsers({ preserveSelection: true }),
        refreshDetail(selectedUserId, { keepVisible: true }),
      ]);
    } catch (error) {
      toast.error((error as Error)?.message || String(error));
    } finally {
      setPendingAction(actionKey, false);
    }
  }

  const availableModels = React.useMemo(() => {
    const fromList = detail?.availableModels?.filter(Boolean) ?? [];
    if (fromList.length) return fromList;
    const fromObjects = detail?.models?.map((item) => String(item.id || "").trim()).filter(Boolean) ?? [];
    return fromObjects;
  }, [detail]);

  const showUsersSkeleton = usersBusy && !users.length && !usersError;
  const showDetailSkeleton = Boolean(selectedUserId && detailBusy && !detail);
  const rosterTitle = users.length ? `Users (${users.length})` : "Users";
  const deletingSelectedUser = Boolean(selectedUserId && pendingActions[`user-delete:${selectedUserId}`]);
  const selectedUser = selectedUserId
    ? detail?.user.userId === selectedUserId
      ? detail.user
      : users.find((user) => user.userId === selectedUserId) ?? null
    : null;
  const selectedUserLabel = selectedUser ? userPrimaryLabel(selectedUser) : null;
  const savingAgentLimit = Boolean(selectedUserId && pendingActions[`user-limits:${selectedUserId}`]);

  return (
    <ConsoleShell title="Users" wide>
      {confirmDialog}
      <div className="min-w-0 space-y-6">
        <ContentSection
          eyebrow="Fleet roster"
          title={rosterTitle}
          action={
            <div className="grid items-center gap-2 @lg:grid-cols-[auto_minmax(0,1fr)_auto]">
              <Button
                type="button"
                variant="secondary"
                disabled={usersBusy}
                onClick={() => void refreshUsers({ preserveSelection: true, notify: true })}
              >
                <RefreshCw className={cn("h-4 w-4", usersBusy ? "animate-spin" : null)} />
                Refresh
              </Button>
              <Input
                value={bootstrapUserId}
                onValueChange={setBootstrapUserId}
                placeholder="Telegram user id"
                spellCheck={false}
              />
              <Button type="button" onClick={() => void bootstrapUser()}>
                <Plus className="h-4 w-4" />
                Bootstrap
              </Button>
            </div>
          }
        >
          {usersError ? (
            <div className="px-4 pb-4 pt-4 md:px-5">
              <InlineError message={usersError} />
            </div>
          ) : null}
          {showUsersSkeleton || users.length ? (
            <div
              ref={rosterRegion}
              tabIndex={0}
              role="region"
              aria-label="User directory"
              aria-busy={usersBusy}
              className="min-w-0 overflow-x-auto overscroll-x-contain focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[#3291ff]"
            >
              <table className="w-full min-w-[95rem] table-fixed border-separate border-spacing-0 text-sm [&_td]:px-2 [&_td]:py-2 [&_th]:px-2">
                <caption className="sr-only">User directory</caption>
                <thead className="text-left text-xs text-neutral-600 dark:text-neutral-400 [&_th]:border-y [&_th]:border-black/10 [&_th]:py-3 [&_th]:font-medium dark:[&_th]:border-white/10">
                  <tr className="whitespace-nowrap">
                    <th scope="col" className="w-44">User</th>
                    <th scope="col" className="w-22">Status</th>
                    <th scope="col" className="w-34">Current agent</th>
                    <th scope="col" className="w-23">Channel</th>
                    <th scope="col" className="w-28">Model</th>
                    <th scope="col" className="w-15 text-right">Agents</th>
                    <th scope="col" className="w-18 text-right">Channels</th>
                    <th scope="col" className="w-17 text-right">Sessions</th>
                    <th scope="col" className="w-21 text-right">24h tokens</th>
                    <th scope="col" className="w-28 text-right">Last active</th>
                    <th scope="col" className="w-16">Source</th>
                    <th scope="col" className="w-32">Username</th>
                    <th scope="col">Telegram</th>
                    <th scope="col" className="w-32">Private chat</th>
                    <th scope="col" className="sticky right-0 z-10 w-12 border-l border-black/10 bg-white dark:border-white/10 dark:bg-neutral-900">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="[&_td]:border-b [&_td]:border-black/10 [&_th]:border-b [&_th]:border-black/10 dark:[&_td]:border-white/10 dark:[&_th]:border-white/10">
                  {showUsersSkeleton ? <UsersRosterSkeleton /> : users.map((user) => (
                    <UserRosterRow
                      key={user.userId}
                      user={user}
                      selected={user.userId === selectedUserId}
                      canDelete={user.userId !== signedInUser?.userId}
                      deleting={Boolean(pendingActions[`user-delete:${user.userId}`])}
                      onView={() => {
                        selectUser(user.userId);
                        requestAnimationFrame(() => detailRegion.current?.focus());
                      }}
                      onDelete={(trigger) => void deleteUser(user, trigger)}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState title="No users" />
          )}
        </ContentSection>

        <section
          ref={detailRegion}
          id="selected-user-details"
          tabIndex={-1}
          aria-label="Selected user details"
          className="space-y-6 scroll-mt-6 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#3291ff]"
        >
          <div key={selectedUserId ?? "user-none"} className="space-y-6">
            {usersError && !selectedUserId ? (
              <ContentSection title="User">
                <InlineError message={usersError} />
              </ContentSection>
            ) : !selectedUserId ? (
              <ContentSection title="User">
                <EmptyState title="No selection" />
              </ContentSection>
            ) : showDetailSkeleton ? (
              <UserDetailSkeleton label={selectedUserLabel || "Loading user"} />
            ) : detailError ? (
              <ContentSection title={selectedUserLabel || `ID ${selectedUserId}`}>
                <InlineError message={detailError} />
              </ContentSection>
            ) : detail ? (
              <>
              <ContentSection
                eyebrow="Selected user"
                title={userPrimaryLabel(detail.user)}
                subtitle={userIdentitySubtitle(detail.user)}

                action={
                  <div className="flex flex-wrap items-center gap-2">
                    {detail.user.email ? <Badge tone="default">web</Badge> : null}
                    {detail.user.telegramProfile ? <Badge tone="default">tg</Badge> : null}
                    {detail.user.initialized ? (
                      <Badge tone="success">initialized</Badge>
                    ) : (
                      <Badge tone="warning">pending</Badge>
                    )}
                    <Badge tone="default">{detail.user.agentCount} agents</Badge>
                    <Badge tone="default">{detail.user.channelCount} channels</Badge>
                  </div>
                }
              >
                <div className="grid gap-3 min-w-0 @lg:grid-cols-2 @3xl:grid-cols-3">
                  <Fact label="Email" value={detail.user.email || "—"} />
                  <Fact
                    label="Telegram ID"
                    value={detail.user.telegramProfile?.userId ? String(detail.user.telegramProfile.userId) : "—"}
                    mono
                  />
                  <Fact
                    label="Telegram user"
                    value={
                      detail.user.telegramProfile?.username
                        ? `@${detail.user.telegramProfile.username}`
                        : detail.user.telegramProfile?.displayName || "—"
                    }
                  />
                  <Fact label="Private chat" value={detail.user.privateChatKey} mono />
                  <Fact label="24h tokens" value={formatCompact(detail.user.usage24h.totalTokens)} mono />
                  <Fact label="Total tokens" value={formatCompact(detail.user.usageTotal.totalTokens)} mono />
                  <Fact label="Agent limit" value={userAgentLimitDetail(detail.user)} />
                  <Fact label="Current agent" value={detail.user.currentAgentId || "—"} mono />
                  <Fact label="Current session" value={detail.user.currentSessionId || "—"} mono />
                  <Fact label="Current channel" value={detail.user.currentChannel?.name || detail.user.currentChannelId || "gateway"} />
                  <Fact label="Current model" value={detail.user.currentModel || "—"} mono />
                  <Fact label="Ready channels" value={`${detail.user.readyChannelCount}/${detail.user.channelCount}`} />
                  <Fact label="Last active" value={formatRelative(detail.user.lastActiveMs)} />
                </div>

                <ManageDetails label="Manage user">
                  <div className="grid gap-4">
                    <form
                      className="grid gap-2"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void saveUserAgentLimit(false);
                      }}
                    >
                      <span className="text-sm font-medium text-neutral-900 dark:text-white">Agent creation limit</span>
                      <div className="grid items-end gap-2 @3xl:grid-cols-[minmax(0,1fr)_auto_auto]">
                        <Input
                          value={agentLimitDraft}
                          onValueChange={setAgentLimitDraft}
                          placeholder={`Default ${detail.user.limits?.defaultMaxAgents ?? detail.user.limits?.maxAgents ?? 20}`}
                          inputMode="numeric"
                          type="number"
                          min={1}
                          step={1}
                        />
                        <Button type="submit" variant="secondary" disabled={savingAgentLimit || !agentLimitDraft.trim()}>
                          <SlidersHorizontal className="h-4 w-4" />
                          {savingAgentLimit ? "Saving…" : "Save limit"}
                        </Button>
                        <Button
                          type="button"
                          variant="secondary"
                          disabled={savingAgentLimit || !detail.user.limits?.maxAgentsOverride}
                          onClick={() => void saveUserAgentLimit(true)}
                        >
                          <RotateCcw className="h-4 w-4" />
                          Reset
                        </Button>
                      </div>
                    </form>

                    <div className="flex flex-wrap items-center gap-2 border-t border-black/10 pt-4 dark:border-white/10">
                      <div className="max-w-[48rem] text-sm leading-6 text-neutral-600 dark:text-neutral-400">
                        Remove this user and their agents, channel settings, Telegram profile, and console sessions.
                      </div>
                      <Button type="button" variant="destructive" disabled={deletingSelectedUser || detail.user.userId === signedInUser?.userId}
                        onClick={(event) => void deleteUser(detail.user, event.currentTarget)}>
                        <Trash2 className="h-4 w-4" />
                        {deletingSelectedUser ? "Deleting…" : "Delete user"}
                      </Button>
                    </div>
                  </div>
                </ManageDetails>
              </ContentSection>

              <div className="grid gap-6">
                <ContentSection
                  eyebrow="Agent fleet"
                  title="Agents"
                  subtitle="Create dedicated agents, switch the active binding, and pin per-agent model defaults."
                  action={
                    <Button
                      type="button"
                      variant={agentComposerOpen ? "default" : "secondary"}
                      aria-expanded={agentComposerOpen}
                      aria-haspopup="dialog"
                      onClick={() => setAgentComposerOpen(true)}
                    >
                      <Plus className="h-4 w-4" />
                      New agent
                    </Button>
                  }
                >
                  <div className="grid gap-4">
                    <FormDialog title="Create agent" open={agentComposerOpen}
                      onOpenChange={setAgentComposerOpen} busy={pendingActions["create-agent"]}>
                      <form
                        className="grid gap-3 p-1"
                        onSubmit={(event) => {
                          event.preventDefault();
                          void createAgent();
                        }}
                      >
                        <div className="grid gap-2">
                          <label className="text-sm font-medium text-neutral-900 dark:text-white" htmlFor="new-agent-name">Agent name</label>
                          <div className="grid gap-2">
                            <Input
                              id="new-agent-name"
                              value={newAgentName}
                              onValueChange={setNewAgentName}
                              placeholder="new-agent"
                            />
                            <Button type="submit" disabled={pendingActions["create-agent"] || !newAgentName.trim()}>
                              <Plus className="h-4 w-4" />
                              Create agent
                            </Button>
                          </div>
                        </div>
                      </form>
                    </FormDialog>

                    {detail.agents.length ? detail.agents.map((agent) => {
                      const isCurrent = detail.user.currentAgentId === agent.agentId;
                      const state = agentProvisioningState(agent);
                      return (
                        <article key={agent.agentId} className="border-b border-black/10 py-4 dark:border-white/10">
                          <div className="grid gap-4 @xl:grid-cols-[minmax(0,1fr)_auto]">
                            <div className="min-w-0">
                              <div className="grid gap-2 justify-items-start">
                                <div className="min-w-0 truncate font-medium text-neutral-900 dark:text-white">{agent.shortName || agent.agentId}</div>
                                {isCurrent ? <Badge tone="primary">current</Badge> : agent.isDefault ? <Badge tone="default">main</Badge> : null}
                                <Badge tone={agentProvisioningTone(agent)}>
                                  {agentProvisioningLabel(agent)}
                                </Badge>
                              </div>
                              <div className="mt-2 grid gap-1 text-xs leading-5 text-neutral-600 dark:text-neutral-400">
                                <span>
                                  session <code className="font-mono">{agent.sessionId || "—"}</code>
                                </span>
                                <span>created {formatWhen(agent.createdAtMs)}</span>
                              </div>
                              {agent.provisioningError ? (
                                <div className="mt-2 text-xs leading-5 text-red-700 dark:text-red-300">{agent.provisioningError}</div>
                              ) : null}
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                              {!isCurrent ? (
                                <Button
                                  type="button"
                                  variant="secondary"
                                  disabled={Boolean(pendingActions[`agent-use:${agent.agentId}`]) || state !== "ready"}
                                  onClick={() => void activateAgent(agent)}
                                >
                                  <UserRoundCheck className="h-4 w-4" />
                                  {pendingActions[`agent-use:${agent.agentId}`] ? "Switching…" : "Use"}
                                </Button>
                              ) : null}
                              {state === "failed" ? (
                                <Button type="button" variant="secondary" onClick={() => void retryAgent(agent)}>
                                  <RefreshCw className="h-4 w-4" />
                                  Retry
                                </Button>
                              ) : null}
                            </div>
                          </div>

                          <ManageDetails label="Manage agent">
                            <div className="grid gap-4">
                              {!agent.isDefault ? (
                                <label className="grid gap-2">
                                  <span className="text-sm font-medium text-neutral-900 dark:text-white">Display name</span>
                                  <div className="grid items-center gap-2 @lg:grid-cols-[minmax(0,1fr)_auto]">
                                    <Input
                                      value={agentNameDraftById[agent.agentId] ?? agent.shortName ?? agent.agentId}
                                      onChange={(event) =>
                                        setAgentNameDraftById((prev) => ({ ...prev, [agent.agentId]: event.target.value }))
                                      }
                                      disabled={state === "pending"}
                                    />
                                    <Button
                                      type="button"
                                      variant="secondary"
                                      disabled={state === "pending" || !(agentNameDraftById[agent.agentId] ?? "").trim()}
                                      onClick={() => void renameAgent(agent)}
                                    >
                                      <Pencil className="h-4 w-4" />
                                      Rename
                                    </Button>
                                  </div>
                                </label>
                              ) : null}

                              <div className="grid gap-2">
                                  <Select
                                    label="Default model"
                                    value={modelDraftByAgent[agent.agentId] ?? agent.model ?? ""}
                                    onValueChange={(model) => setModelDraftByAgent((prev) => ({ ...prev, [agent.agentId]: model }))}
                                    options={availableModels.length
                                      ? availableModels.map((model) => ({ value: model, label: model }))
                                      : [{ value: agent.model || "", label: agent.model || "gpt-5.5" }]}
                                    placeholder="Select a model"
                                  />
                                  <Button type="button" variant="secondary" size="lg" onClick={() => void saveAgentModel(agent)}>
                                    <Bot className="h-4 w-4" />
                                    Save model
                                  </Button>
                                </div>

                              <div className="flex flex-wrap items-center gap-2 border-t border-black/10 pt-4 dark:border-white/10">
                                <div className="text-xs leading-5 text-neutral-600 dark:text-neutral-400">
                                  <div className="break-all">
                                    agent id <code className="font-mono">{agent.agentId}</code>
                                  </div>
                                  <div>updated {formatWhen(agent.provisioningUpdatedAtMs || agent.lastReadyAtMs)}</div>
                                </div>
                                {!agent.isDefault ? (
                                  <Button type="button" variant="destructive" onClick={() => void deleteAgent(agent)}>
                                    <Trash2 className="h-4 w-4" />
                                    Delete agent
                                  </Button>
                                ) : null}
                              </div>
                            </div>
                          </ManageDetails>
                        </article>
                      );
                    }) : (
                      <EmptyState title="No agents" />
                    )}
                  </div>
                </ContentSection>

                <ContentSection
                  eyebrow="Upstreams"
                  title="Channels"
                  subtitle="Switch upstreams and set gateway access."
                  action={
                    <Button
                      type="button"
                      variant={channelComposerOpen ? "default" : "secondary"}
                      aria-expanded={channelComposerOpen}
                      aria-haspopup="dialog"
                      onClick={() => setChannelComposerOpen(true)}
                    >
                      <Plus className="h-4 w-4" />
                      New channel
                    </Button>
                  }
                >
                  <div className="grid gap-4">
                    <FormDialog title="Create channel" open={channelComposerOpen}
                      onOpenChange={setChannelComposerOpen} busy={pendingActions["create-channel"]}>
                      <form
                        className="grid gap-3 p-1"
                        onSubmit={(event) => {
                          event.preventDefault();
                          void createChannel();
                        }}
                      >
                        <div className="grid gap-4 min-w-0 @lg:grid-cols-2">
                          <label className="grid gap-2">
                            <span className="text-sm font-medium text-neutral-900 dark:text-white">Channel name</span>
                            <Input
                              value={newChannelName}
                              onValueChange={setNewChannelName}
                              placeholder="provider"
                            />
                          </label>
                          <label className="grid gap-2">
                            <span className="text-sm font-medium text-neutral-900 dark:text-white">Base URL</span>
                            <Input
                              value={newChannelBaseUrl}
                              onValueChange={setNewChannelBaseUrl}
                              placeholder="https://provider/v1"
                              type="url"
                            />
                          </label>
                          <label className="grid gap-2 @lg:col-span-2">
                            <span className="text-sm font-medium text-neutral-900 dark:text-white">API key</span>
                            <Input
                              value={newChannelApiKey}
                              onValueChange={setNewChannelApiKey}
                              placeholder="api key"
                              type="password"
                            />
                          </label>
                        </div>
                        <div className="mt-4">
                          <Button
                            type="submit"
                            disabled={pendingActions["create-channel"] || !newChannelName.trim() || !newChannelBaseUrl.trim() || !newChannelApiKey.trim()}
                          >
                            <Plus className="h-4 w-4" />
                            Create channel
                          </Button>
                        </div>
                      </form>
                    </FormDialog>

                    {detail.channels.channels.length ? detail.channels.channels.map((channel) => (
                        <article key={channel.channelId} className="border-b border-black/10 py-4 dark:border-white/10">
                          <div className="grid gap-4 @xl:grid-cols-[minmax(0,1fr)_auto]">
                            <div className="min-w-0">
                              <div className="grid gap-2 justify-items-start">
                                <div className="min-w-0 truncate font-medium text-neutral-900 dark:text-white">{channel.name}</div>
                                {channel.selected ? <Badge tone="primary">selected</Badge> : null}
                                {channel.disabledByAdmin ? (
                                  <Badge tone="warning">blocked</Badge>
                                ) : channel.ready ? (
                                  <Badge tone="success">ready</Badge>
                                ) : (
                                  <Badge tone="warning">needs setup</Badge>
                                )}
                              </div>
                              <div className="mt-2 text-xs leading-5 text-neutral-600 dark:text-neutral-400">
                                {channel.baseUrl || "Gateway-managed channel"}
                                {channel.apiKeyMasked ? ` · key ${channel.apiKeyMasked}` : ""}
                              </div>
                              <div className="mt-1 grid gap-1 text-xs leading-5 text-neutral-600 dark:text-neutral-400">
                                {channel.channelId === "gateway" ? (
                                  <span>gateway access {gatewayAccessBadge(channel).label}</span>
                                ) : null}
                                {channel.isBuiltin ? <span>{channel.builtinKind || "builtin"}</span> : null}
                              </div>
                              {!channel.ready && channel.reason ? (
                                <div className="mt-2 text-xs leading-5 text-amber-300">{channel.reason}</div>
                              ) : null}
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                              {!channel.selected && channel.ready ? (
                                <Button
                                  type="button"
                                  variant="secondary"
                                  disabled={Boolean(pendingActions[`channel-select:${channel.channelId}`])}
                                  onClick={() => void selectChannel(channel)}
                                >
                                  <RadioTower className="h-4 w-4" />
                                  {pendingActions[`channel-select:${channel.channelId}`] ? "Switching…" : "Select"}
                                </Button>
                              ) : null}
                            </div>
                          </div>

                          <ManageDetails label="Manage channel">
                            <div className="grid gap-4">
                              {channel.canRename ? (
                                <label className="grid gap-2">
                                  <span className="text-sm font-medium text-neutral-900 dark:text-white">Display name</span>
                                  <div className="grid items-center gap-2 @lg:grid-cols-[minmax(0,1fr)_auto]">
                                    <Input
                                      value={channelNameDraftById[channel.channelId] ?? channel.name}
                                      onChange={(event) =>
                                        setChannelNameDraftById((prev) => ({ ...prev, [channel.channelId]: event.target.value }))
                                      }
                                    />
                                    <Button
                                      type="button"
                                      variant="secondary"
                                      disabled={!(channelNameDraftById[channel.channelId] ?? "").trim()}
                                      onClick={() => void renameChannel(channel)}
                                    >
                                      <Pencil className="h-4 w-4" />
                                      Rename
                                    </Button>
                                  </div>
                                </label>
                              ) : null}

                              {channel.canSetKey ? (
                                <label className="grid gap-2">
                                  <span className="text-sm font-medium text-neutral-900 dark:text-white">API key</span>
                                  <div className="grid items-center gap-2 @lg:grid-cols-[minmax(0,1fr)_auto]">
                                    <Input
                                      value={channelKeyDraftById[channel.channelId] ?? ""}
                                      onChange={(event) =>
                                        setChannelKeyDraftById((prev) => ({ ...prev, [channel.channelId]: event.target.value }))
                                      }
                                      placeholder={channel.apiKeyMasked ? "Replace existing key" : "Set API key"}
                                      type="password"
                                    />
                                    <Button
                                      type="button"
                                      variant="secondary"
                                      disabled={!channelKeyDraftById[channel.channelId]?.trim()}
                                      onClick={() => void setChannelKey(channel)}
                                    >
                                      <KeyRound className="h-4 w-4" />
                                      Save key
                                    </Button>
                                  </div>
                                </label>
                              ) : null}

                              <div className="flex flex-wrap items-center gap-2 border-t border-black/10 pt-4 dark:border-white/10">
                                {channel.canAdminToggleAccess
                                  ? gatewayAccessActions(channel).map((action) => (
                                      <Button
                                        key={`${channel.channelId}:${action.mode}`}
                                        type="button"
                                        variant={action.variant}
                                        disabled={Boolean(pendingActions[`channel-access:${channel.channelId}`])}
                                        onClick={() => void setBuiltinChannelAccess(channel, action.mode)}
                                      >
                                        {pendingActions[`channel-access:${channel.channelId}`] ? "Saving…" : action.label}
                                      </Button>
                                    ))
                                  : null}
                                {channel.canClearKey ? (
                                  <Button type="button" variant="secondary" onClick={() => void clearChannelKey(channel)}>
                                    Clear key
                                  </Button>
                                ) : null}
                                {channel.canDelete ? (
                                  <Button type="button" variant="destructive" onClick={() => void deleteChannel(channel)}>
                                    <Trash2 className="h-4 w-4" />
                                    Delete channel
                                  </Button>
                                ) : null}
                              </div>
                            </div>
                          </ManageDetails>
                        </article>
                    )) : (
                      <EmptyState title="No channels" />
                    )}
                  </div>
                </ContentSection>
              </div>

              <ContentSection
                eyebrow="Ledger"
                title="Usage"
              >
                <div className="min-w-0">
                  <ul className="grid min-w-0 text-sm">
                  {detail.recentUsage.map((entry) => (
                    <li
                      key={[
                        entry.createdAtMs,
                        entry.responseId || "",
                        entry.sessionId || "",
                        entry.agentId || "",
                        entry.channelId || "",
                        entry.model || entry.requestedModel || "",
                      ].join(":")}
                      className="border-t border-black/10 dark:border-white/10"
                    >
                      <dl className="grid min-w-0 gap-3 py-4 @md:grid-cols-2 @xl:grid-cols-3 @4xl:grid-cols-4">
                        <RecordField label="When" className="text-neutral-600 dark:text-neutral-400">{formatWhen(entry.createdAtMs)}</RecordField>
                        <RecordField label="Agent" className="font-mono text-[12.5px]">{entry.agentId || "—"}</RecordField>
                        <RecordField label="Channel">{entry.channelName || entry.channelId || "—"}</RecordField>
                        <RecordField label="Model" className="font-mono text-[12.5px]">{entry.model || entry.requestedModel || "—"}</RecordField>
                        <RecordField label="Tokens" className="font-medium">{formatInt(entry.totalTokens)}</RecordField>
                        <RecordField label="Status">
                          <span className={cn(
                            "inline-flex items-center rounded-md border px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.08em]",
                            entry.error ? "border-red-600/36 dark:border-red-400/36 bg-red-600/10 text-red-700 dark:text-red-300" : "border-emerald-500/28 bg-emerald-500/10 text-emerald-400"
                          )}>
                            {entry.error ? "error" : entry.status || "ok"}
                          </span>
                        </RecordField>
                      </dl>
                    </li>
                  ))}
                  </ul>
                  {!detail.recentUsage.length ? (
                    <div className="px-4 py-8 text-center text-sm text-neutral-600 dark:text-neutral-400">No usage</div>
                  ) : null}
                </div>
              </ContentSection>
              </>
            ) : null}
          </div>
        </section>
      </div>
    </ConsoleShell>
  );
}

function ManageDetails({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Disclosure label={label} className="mt-4">
      <div className="grid gap-3 p-1">{children}</div>
    </Disclosure>
  );
}

function gatewayAccessBadge(channel: AdminChannelEntry): { label: string; tone: "default" | "success" | "warning" } {
  const accessMode = channel.accessMode ?? "inherit";
  const defaultEnabled = channel.gatewayOpenaiDefaultEnabled !== false;
  if (accessMode === "allow") {
    return { label: "allow", tone: "success" };
  }
  if (accessMode === "deny") {
    return { label: "deny", tone: "warning" };
  }
  return {
    label: defaultEnabled ? "default on" : "default off",
    tone: defaultEnabled ? "default" : "warning",
  };
}

function gatewayAccessActions(
  channel: AdminChannelEntry,
): Array<{ mode: "inherit" | "allow" | "deny"; label: string; variant: "secondary" | "destructive" }> {
  const actions: Array<{ mode: "inherit" | "allow" | "deny"; label: string; variant: "secondary" | "destructive" }> = [];
  const enabled = channel.enabledForUser !== false;
  actions.push({
    mode: enabled ? "deny" : "allow",
    label: enabled ? "Deny" : "Allow",
    variant: enabled ? "destructive" : "secondary",
  });
  if ((channel.accessMode ?? "inherit") !== "inherit") {
    actions.push({
      mode: "inherit",
      label: "Default",
      variant: "secondary",
    });
  }
  return actions;
}

function UserRosterRow({
  user, selected, canDelete, deleting, onView, onDelete,
}: {
  user: AdminUserSummary;
  selected: boolean;
  canDelete: boolean;
  deleting: boolean;
  onView: () => void;
  onDelete: (trigger?: HTMLButtonElement) => void;
}) {
  const trigger = React.useRef<HTMLButtonElement>(null);
  const label = userPrimaryLabel(user);
  const agent = user.currentAgentId || user.defaultAgentId || "—";
  const channel = user.currentChannel?.name || user.currentChannelId || "gateway";
  const model = user.currentModel || "—";
  const username = user.username?.trim() || "—";
  const telegram = formatTelegramIdentity(user.telegramProfile) || "—";
  const privateChat = user.privateChatKey?.trim() || "—";
  const sources = [user.email && "Web", user.telegramProfile && "TG"].filter(Boolean).join(" · ");
  return (
    <tr className="whitespace-nowrap hover:bg-black/3 dark:hover:bg-white/4">
      <th scope="row" aria-current={selected ? "true" : undefined} className="text-left font-medium aria-[current=true]:text-blue-700 dark:aria-[current=true]:text-blue-300">
        <span className="block truncate" title={label}>{label}</span>
      </th>
      <td className={cn("text-xs font-medium", user.initialized ? "text-green-700 dark:text-green-400" : "text-amber-700 dark:text-amber-400")}>
        {user.initialized ? "Initialized" : "Pending"}
      </td>
      <td className="font-mono text-xs"><span className="block truncate" title={agent}>{agent}</span></td>
      <td><span className="block truncate" title={channel}>{channel}</span></td>
      <td className="font-mono text-xs"><span className="block truncate" title={model}>{model}</span></td>
      <td className="text-right tabular-nums">{userAgentLimitLabel(user)}</td>
      <td className="text-right tabular-nums">
        <span title={`${user.readyChannelCount} of ${user.channelCount} channels ready`}>
          {formatInt(user.readyChannelCount)}/{formatInt(user.channelCount)}
        </span>
      </td>
      <td className="text-right tabular-nums">{formatInt(user.sessionCount)}</td>
      <td className="text-right tabular-nums" title={formatInt(user.usage24h.totalTokens)}>{formatCompact(user.usage24h.totalTokens)}</td>
      <td className="text-right text-xs text-neutral-600 dark:text-neutral-400" title={formatWhen(user.lastActiveMs)}>
        <span className="block truncate">{formatRelative(user.lastActiveMs)}</span>
      </td>
      <td className="text-xs text-neutral-600 dark:text-neutral-400">{sources || "—"}</td>
      <td><span className="block truncate" title={username}>{username}</span></td>
      <td><span className="block truncate" title={telegram}>{telegram}</span></td>
      <td className="font-mono text-xs"><span className="block truncate" title={privateChat}>{privateChat}</span></td>
      <td className="sticky right-0 z-10 border-l border-black/10 bg-white text-center dark:border-white/10 dark:bg-neutral-900">
        <GlassMenu tempo="quick">
          <GlassMenuTrigger ref={trigger} aria-label={`Actions for ${label}`} className="size-8! px-0!">
            <Ellipsis aria-hidden="true" />
          </GlassMenuTrigger>
          <GlassMenuContent align="end">
            <GlassMenuItem aria-controls="selected-user-details" onSelect={onView}>
              <UserRound aria-hidden="true" /> View details
            </GlassMenuItem>
            <GlassMenuSeparator />
            <GlassMenuItem destructive disabled={!canDelete || deleting} onSelect={() => onDelete(trigger.current ?? undefined)}>
              <Trash2 aria-hidden="true" /> {deleting ? "Deleting…" : "Delete user"}
            </GlassMenuItem>
          </GlassMenuContent>
        </GlassMenu>
      </td>
    </tr>
  );
}

function UsersRosterSkeleton() {
  return (
    <>
      {Array.from({ length: 3 }, (_, index) => (
        <tr key={index} aria-hidden="true">
          <td colSpan={15}><Skeleton className="my-2 h-3 w-40" /></td>
        </tr>
      ))}
    </>
  );
}

function UserDetailSkeleton({ label }: { label: string }) {
  return (
    <>
      <ContentSection
        eyebrow="Selected user"
        title={label}

      >
        <div className="grid gap-3 min-w-0 @lg:grid-cols-2 @3xl:grid-cols-3">
          {Array.from({ length: 8 }).map((_, index) => (
            <div
              key={index}
              className="min-w-0 border-b border-black/10 py-2 dark:border-white/10"
            >
              <Skeleton className="h-3 w-24 rounded-full" />
              <Skeleton className="mt-3 h-5 w-40" />
            </div>
          ))}
        </div>
      </ContentSection>

      <div className="grid gap-6">
        <ContentSection eyebrow="Agent fleet" title="Agents">
          <div className="grid gap-3">
            {Array.from({ length: 2 }).map((_, index) => (
              <div
                key={index}
                className="min-w-0 border-b border-black/10 py-3 dark:border-white/10"
              >
                <Skeleton className="h-5 w-40" />
                <Skeleton className="mt-3 h-3 w-56" />
                <div className="mt-4 grid gap-2">
                  <Skeleton className="h-10 w-full" />
                  <Skeleton className="h-10 w-full" />
                </div>
              </div>
            ))}
          </div>
        </ContentSection>

        <ContentSection eyebrow="Upstreams" title="Channels">
          <div className="grid gap-3">
            {Array.from({ length: 3 }).map((_, index) => (
              <div
                key={index}
                className="min-w-0 border-b border-black/10 py-3 dark:border-white/10"
              >
                <Skeleton className="h-5 w-32" />
                <Skeleton className="mt-3 h-3 w-64" />
                <div className="mt-4 grid gap-2">
                  <Skeleton className="h-8 w-24" />
                  <Skeleton className="h-8 w-36" />
                </div>
              </div>
            ))}
          </div>
        </ContentSection>
      </div>

      <ContentSection
        eyebrow="Ledger"
        title="Usage"
      >
        <div className="space-y-3">
          {Array.from({ length: 6 }).map((_, index) => (
            <div key={index} className="grid gap-3 border-t border-black/10 py-3 first:border-t-0 dark:border-white/10">
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-20" />
            </div>
          ))}
        </div>
      </ContentSection>
    </>
  );
}
