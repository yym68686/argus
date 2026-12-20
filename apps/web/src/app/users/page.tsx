"use client";

import React from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, Activity, Bot, ChevronLeft, ChevronRight, KeyRound, Pencil, Plus, RadioTower, RefreshCw, RotateCcw, Search, SlidersHorizontal, Trash2, UserRoundCheck } from "lucide-react";
import { toast } from "@/components/argus-ui/notifications";

import { useConfirmDialog } from "@/components/confirm-dialog";
import { useAuth } from "@/components/admin-gate";
import { Badge, EmptyState, Fact, InlineError, ContentSection, Skeleton } from "@/components/console-primitives";
import { ConsoleShell } from "@/components/console-shell";
import { Button, Input, Select } from "@/components/argus-ui/controls";
import { FormDialog } from "@/components/argus-ui/form-dialog";
import { useT, useLocale, translateNow } from "@/lib/i18n";
import { compareValues, FilterMenu } from "@/components/argus-ui/directory";
import { Status } from "@/components/argus-ui/status";
import { Disclosure } from "@/components/argus-ui/disclosure";
import { RecentCalls } from "@/components/argus-ui/activity";
import { agentMutationToast, agentProvisioningState } from "@/lib/agents";
import { RecordMenu } from "@/components/argus-ui/record-menu";
import {
  type AdminAgentEntry,
  type AdminChannelEntry,
  type AdminUserDetailResponse,
  type AdminUserSummary,
  fetchAdminUserDetail,
  fetchAdminUsers,
  updateAdminUserBan,
  updateAdminUserLimits,
} from "@/lib/admin";
import { formatCompact, formatInt, formatRelative, formatWhen } from "@/lib/format";
import { cn } from "@/lib/utils";
import { gatewayFetchJson, useGatewayWsUrlState } from "@/lib/gateway";

const rosterTableClass = "w-full table-fixed border-collapse text-[13px] [&_td]:px-1 [&_td]:py-2 [&_th]:px-1 @lg:[&_td]:px-1.5 @lg:[&_th]:px-1.5 @lg:[&_th:first-child]:pl-4 @lg:[&_td:last-child]:pr-4";
const rosterBodyClass = "[&_tr]:border-b [&_tr]:transition-colors";

type RosterLayout = { pageStarts: number[]; scrollableEmails: Set<string> };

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
  if (privateChatKey) return translateNow("Private chat {0}", privateChatKey);
  return `ID ${user.userId}`;
}

function currentUserAgent(row: AdminUserSummary) {
  return row.agentCount ? row.currentAgentId || row.defaultAgentId : null;
}

function currentUserModel(row: AdminUserSummary) {
  return currentUserAgent(row) ? row.currentModel : null;
}

const userColumns = [
  { label: "User", value: userPrimaryLabel, className: "" },
  { label: "Status", value: (row) => userState(row), className: "w-16 @sm:w-24" },
  { label: "Current agent", value: currentUserAgent, className: "hidden @lg:table-cell @lg:w-[12%]" },
  { label: "Model", value: currentUserModel, className: "hidden @lg:table-cell @lg:w-[10%]" },
  { label: "Agents", value: (row) => row.agentCount, className: "hidden text-right @3xl:table-cell @3xl:w-[6%]" },
  { label: "Sessions", value: (row) => row.sessionCount, className: "hidden text-right @4xl:table-cell @4xl:w-[7%]" },
  { label: "24h tokens", value: (row) => row.usage24h.totalTokens, className: "hidden text-right @3xl:table-cell @3xl:w-[8%]" },
  { label: "Last active", value: (row) => row.lastActiveMs, className: "hidden text-right @lg:table-cell @lg:w-[9%]" },
  { label: "Source", value: (row) => userSources(row), className: "hidden @5xl:table-cell @5xl:w-[7%]" },
] satisfies { label: string; value: (user: AdminUserSummary) => string | number | null | undefined; className: string }[];

type UserSort = { column: number; direction: "asc" | "desc" };
function userState(row: AdminUserSummary) {
  return row.banned ? "Banned" : row.initialized ? "Initialized" : "Pending";
}
function userSources(row: AdminUserSummary) {
  return [row.email && "Web", row.telegramProfile && "TG"].filter(Boolean).join(" · ");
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
  return user.limits?.maxAgentsOverride ? translateNow("{0} custom", formatInt(maxAgents)) : translateNow("{0} default", formatInt(maxAgents));
}

function userAgentLimitDraft(user: Pick<AdminUserSummary, "limits"> | null | undefined): string {
  const override = user?.limits?.maxAgentsOverride;
  return typeof override === "number" && Number.isFinite(override) && override > 0 ? String(override) : "";
}

export default function UsersPage() {
  const t = useT();
  const locale = useLocale();
  const [filter, setFilter] = React.useState("");
  const [sort, setSort] = React.useState<UserSort>();
  const { confirm, confirmDialog } = useConfirmDialog();
  const { user: signedInUser } = useAuth();
  const [wsUrl] = useGatewayWsUrlState();
  const [users, setUsers] = React.useState<AdminUserSummary[]>([]);
  const [usersBusy, setUsersBusy] = React.useState(true);
  const [usersError, setUsersError] = React.useState<string | null>(null);
  const [selectedUserId, setSelectedUserId] = React.useState<number | null>(null);
  const [detail, setDetail] = React.useState<AdminUserDetailResponse | null>(null);
  const [detailBusy, setDetailBusy] = React.useState(false);
  const [detailError, setDetailError] = React.useState<string | null>(null);
  const [query, setQuery] = React.useState("");
  const [pageOffset, setPageOffset] = React.useState(0);
  const [rosterLayout, setRosterLayout] = React.useState<RosterLayout | null>(null);
  const [bootstrapOpen, setBootstrapOpen] = React.useState(false);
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
  const detailTrigger = React.useRef<HTMLButtonElement | null>(null);
  const newAgentTrigger = React.useRef<HTMLButtonElement>(null);
  const searchInput = React.useRef<HTMLInputElement>(null);
  const bootstrapTrigger = React.useRef<HTMLButtonElement>(null);
  const usersRequest = React.useRef(0);
  const rosterRegion = React.useRef<HTMLDivElement>(null);
  const rosterMeasurements = React.useRef<HTMLTableElement>(null);
  const detailSelection = React.useRef<number | null>(null);
  const detailRequest = React.useRef(0);

  React.useLayoutEffect(() => {
    detailSelection.current = selectedUserId;
    return () => { detailRequest.current += 1; };
  }, [selectedUserId, wsUrl]);

  const refreshUsers = React.useCallback(
    async (opts?: { notify?: boolean }) => {
      const request = ++usersRequest.current;
      setUsersBusy(true);
      setUsersError(null);
      try {
        const response = await fetchAdminUsers(wsUrl);
        if (request === usersRequest.current) {
          setUsers(response.users ?? []);
        }
      } catch (error) {
        if (request !== usersRequest.current) return;
        const message = (error as Error)?.message || String(error);
        setUsersError(message);
        if (opts?.notify) {
          toast.error(message);
        }
      } finally {
        if (request === usersRequest.current) setUsersBusy(false);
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

  function openUser(userId: number, trigger: HTMLButtonElement | null) {
    detailTrigger.current = trigger;
    setSelectedUserId(userId);
    setDetailBusy(true);
  }

  function closeUser() {
    detailSelection.current = null;
    detailRequest.current += 1;
    setSelectedUserId(null);
    setDetail(null);
    setDetailBusy(false);
    setDetailError(null);
    setAgentComposerOpen(false);
    setChannelComposerOpen(false);
    setNewAgentName("");
    setNewChannelName("");
    setNewChannelBaseUrl("");
    setNewChannelApiKey("");
    setAgentLimitDraft("");
    setModelDraftByAgent({});
    setAgentNameDraftById({});
    setChannelNameDraftById({});
    setChannelKeyDraftById({});
  }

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
        refreshUsers(),
        refreshDetail(selectedUserId, { keepVisible: true }),
      ]);
    }, 3000);
    return () => window.clearTimeout(timer);
  }, [detail, refreshDetail, refreshUsers, selectedUserId]);

  async function bootstrapUser(): Promise<void> {
    const value = bootstrapUserId.trim();
    const userId = Number(value);
    if (pendingActions.bootstrap) return;
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(userId) || userId <= 0) {
      toast.error("Enter a valid Telegram user id");
      return;
    }
    setPendingAction("bootstrap", true);
    try {
      await gatewayFetchJson(wsUrl, `/admin/users/${encodeURIComponent(String(userId))}/bootstrap`, {
        method: "POST",
      });
      toast.success(translateNow("Telegram user {0} initialized", userId));
      setBootstrapUserId("");
      setBootstrapOpen(false);
      await refreshUsers();
    } catch (error) {
      toast.error((error as Error)?.message || String(error));
    } finally {
      setPendingAction("bootstrap", false);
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
        refreshUsers(),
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
      body: translateNow("Delete {0}? This will remove the user's agents, channel settings, Telegram profile, and console sessions.", label),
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
      if (document.activeElement === trigger) searchInput.current?.focus({ preventScroll: true });
      setUsers((current) => current.filter((entry) => entry.userId !== userId));
      await refreshUsers();
      toast.success(
        translateNow("Deleted {0} ({1} agents, {2} custom channels)", label, response.deletedAgentIds?.length ?? 0, response.deletedCustomChannelIds?.length ?? 0),
      );
    } catch (error) {
      toast.error((error as Error)?.message || String(error));
    } finally {
      setPendingAction(actionKey, false);
    }
  }

  async function changeUserBan(user: AdminUserSummary, trigger: HTMLElement): Promise<void> {
    const { userId } = user;
    const actionKey = `user-ban:${userId}`;
    if (userId === signedInUser?.userId || pendingActions[actionKey]) return;
    const banned = !user.banned;
    const label = userPrimaryLabel(user);
    if (banned && !await confirm({
      title: "Ban user?",
      body: translateNow("Ban {0}? This will sign them out and block access through the web console, API keys, and Telegram.", label),
      confirmLabel: "Ban user",
      tone: "destructive",
    }, trigger)) return;

    setPendingAction(actionKey, true);
    try {
      const result = await updateAdminUserBan(wsUrl, userId, banned);
      updateUserSummary(userId, (entry) => ({ ...entry, banned: result.banned }));
      toast.success(result.banned ? translateNow("Banned {0}", label) : translateNow("Unbanned {0}", label));
      await refreshUsers();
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
      if (detailSelection.current === selectedUserId) setAgentLimitDraft(userAgentLimitDraft(updatedUser));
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
        refreshUsers(),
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
        refreshUsers(),
        refreshDetail(selectedUserId, { keepVisible: true }),
      ]);
    } catch (error) {
      const previousUser = previousUsers.find((user) => user.userId === selectedUserId);
      if (previousUser) updateUserSummary(selectedUserId, () => previousUser);
      if (previousDetail) updateUserDetail(selectedUserId, () => previousDetail);
      toast.error((error as Error)?.message || String(error));
    } finally {
      setPendingAction(actionKey, false);
    }
  }

  async function deleteAgent(agent: AdminAgentEntry, trigger?: HTMLElement): Promise<void> {
    const actionKey = `agent-delete:${agent.agentId}`;
    if (!selectedUserId || !agent.isOwner || pendingActions[actionKey]) return;
    const label = agent.shortName || agent.agentId;
    const confirmed = await confirm({
      title: "Delete agent?",
      body: agent.isDefault
        ? t("Delete {0}? This removes the user's default agent and clears chat bindings to it.", label)
        : t("Delete {0}? Its dedicated session binding and connection details will be removed.", label),
      confirmLabel: "Delete agent",
      tone: "destructive",
    }, trigger);
    if (!confirmed) return;
    setPendingAction(actionKey, true);
    try {
      await gatewayFetchJson(wsUrl, `/admin/users/${selectedUserId}/agents/${encodeURIComponent(agent.agentId)}`, {
        method: "DELETE",
      });
      if (document.activeElement === trigger) newAgentTrigger.current?.focus({ preventScroll: true });
      toast.success("Agent deleted");
      await Promise.all([
        refreshUsers(),
        refreshDetail(selectedUserId, { keepVisible: true }),
      ]);
    } catch (error) {
      toast.error((error as Error)?.message || String(error));
    } finally {
      setPendingAction(actionKey, false);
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
        refreshUsers(),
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
        refreshUsers(),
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
        refreshUsers(),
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
        refreshUsers(),
        refreshDetail(selectedUserId, { keepVisible: true }),
      ]);
    } catch (error) {
      const previousUser = previousUsers.find((user) => user.userId === selectedUserId);
      if (previousUser) updateUserSummary(selectedUserId, () => previousUser);
      if (previousDetail) updateUserDetail(selectedUserId, () => previousDetail);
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
        refreshUsers(),
        refreshDetail(selectedUserId, { keepVisible: true }),
      ]);
    } catch (error) {
      toast.error((error as Error)?.message || String(error));
    }
  }

  async function deleteChannel(channel: AdminChannelEntry, trigger: HTMLElement): Promise<void> {
    if (!selectedUserId) return;
    const confirmed = await confirm({
      title: "Delete channel?",
      body: translateNow("Delete channel {0}?", channel.name || channel.channelId),
      confirmLabel: "Delete channel",
      tone: "destructive",
    }, trigger);
    if (!confirmed) return;
    try {
      await gatewayFetchJson(
        wsUrl,
        `/admin/users/${selectedUserId}/channels/${encodeURIComponent(channel.channelId)}`,
        { method: "DELETE" },
      );
      toast.success("Channel deleted");
      await Promise.all([
        refreshUsers(),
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
      if (detailSelection.current === selectedUserId) {
        setChannelKeyDraftById((prev) => ({ ...prev, [channel.channelId]: "" }));
      }
      await Promise.all([
        refreshUsers(),
        refreshDetail(selectedUserId, { keepVisible: true }),
      ]);
    } catch (error) {
      toast.error((error as Error)?.message || String(error));
    }
  }

  async function clearChannelKey(channel: AdminChannelEntry, trigger: HTMLElement): Promise<void> {
    if (!selectedUserId) return;
    const confirmed = await confirm({
      title: "Clear API key?",
      body: translateNow("Clear API key for {0}?", channel.name || channel.channelId),
      confirmLabel: "Clear key",
      tone: "destructive",
    }, trigger);
    if (!confirmed) return;
    try {
      await gatewayFetchJson(
        wsUrl,
        `/admin/users/${selectedUserId}/channels/${encodeURIComponent(channel.channelId)}/key`,
        { method: "DELETE" },
      );
      toast.success("Key cleared");
      await Promise.all([
        refreshUsers(),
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
        refreshUsers(),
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
  const search = query.trim().toLowerCase().replace(/^@/, "");
  const matches = React.useMemo(() => {
    const filtered = users.filter((row) => (!filter || userState(row) === filter) && (!search || [
      row.userId, row.email, row.username, row.telegramProfile?.userId, currentUserAgent(row), currentUserModel(row),
      row.telegramProfile?.username, row.telegramProfile?.displayName, row.privateChatKey,
    ].some((value) => String(value ?? "").toLowerCase().includes(search))));
    if (!sort) return filtered;
    const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
    const { value } = userColumns[sort.column];
    return filtered.sort((a, b) => compareValues(value(a), value(b), sort.direction, collator));
  }, [filter, locale, search, sort, users]);
  const pageSort = (column: number) => {
    setPageOffset(0);
    setSort({ column, direction: sort?.column === column ? (sort.direction === "asc" ? "desc" : "asc") : (column >= 4 && column <= 7 ? "desc" : "asc") });
  };
  const pageStarts = rosterLayout?.pageStarts;
  const pageCount = pageStarts?.length ?? 1;
  const lastUserIndex = Math.max(0, matches.length - 1);
  const anchor = Math.min(pageOffset, lastUserIndex);
  if (anchor !== pageOffset) setPageOffset(anchor);
  const nextPageIndex = pageStarts?.findIndex((start) => start > anchor) ?? -1;
  const pageIndex = (nextPageIndex < 0 ? pageCount : nextPageIndex) - 1;
  const pageStart = pageStarts?.[pageIndex] ?? 0;
  const visibleUsers = matches.slice(pageStart, pageStarts ? pageStarts[pageIndex + 1] : 1);
  const showTable = showUsersSkeleton || matches.length > 0;

  React.useLayoutEffect(() => {
    const container = rosterRegion.current;
    const table = rosterMeasurements.current;
    const header = table?.tHead;
    const body = table?.tBodies[0];
    if (!container || !table || !header || !body) return;

    const fitRows = () => {
      const headerHeight = header.getBoundingClientRect().height;
      container.style.setProperty("--roster-header-height", `${headerHeight}px`);
      // Reserve a pixel for the collapsed table borders and subpixel rounding.
      const availableHeight = container.clientHeight - headerHeight - 1;
      const starts = [0];
      const scrollableEmails = new Set<string>();
      let usedHeight = 0;
      Array.from(body.rows).forEach((row, index) => {
        const height = row.getBoundingClientRect().height;
        if (usedHeight > 0 && usedHeight + height > availableHeight) {
          starts.push(index);
          usedHeight = 0;
        }
        usedHeight += height;
        const email = row.querySelector<HTMLElement>("[data-user-email]");
        if (email && email.scrollHeight > email.clientHeight) scrollableEmails.add(email.textContent);
      });
      setRosterLayout((previous) => previous
        && previous.pageStarts.length === starts.length
        && previous.pageStarts.every((start, index) => start === starts[index])
        && previous.scrollableEmails.size === scrollableEmails.size
        && [...scrollableEmails].every((email) => previous.scrollableEmails.has(email))
        ? previous : { pageStarts: starts, scrollableEmails });
    };

    const observer = new ResizeObserver(fitRows);
    observer.observe(container);
    observer.observe(table);
    observer.observe(header);
    fitRows();
    return () => observer.disconnect();
  }, [matches]);

  const selectedUser = selectedUserId
    ? detail?.user.userId === selectedUserId
      ? detail.user
      : users.find((user) => user.userId === selectedUserId) ?? null
    : null;
  const selectedUserLabel = selectedUser ? userPrimaryLabel(selectedUser) : null;
  const savingAgentLimit = Boolean(selectedUserId && pendingActions[`user-limits:${selectedUserId}`]);

  return (
    <ConsoleShell
      title={t("Users")}
      compactHeader
      fitViewport
      wide
      actions={
        <div className="grid w-[min(100cqw,24rem)] grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-1 @lg:w-[37rem] @lg:gap-2 [@media(max-height:560px)]:@min-[20rem]:max-w-[min(calc(100cqw_-_6.25rem),24rem)]">
          <Button
            type="button"
            variant="secondary"
            aria-label={t("Refresh")}
            className="px-2 @min-[20rem]:px-3 @sm:px-4"
            disabled={usersBusy}
            onClick={() => void refreshUsers({ notify: true })}
          >
            <RefreshCw className={cn("h-4 w-4", usersBusy && "motion-safe:animate-spin")} aria-hidden />
            <span className="hidden @sm:inline">{t("Refresh")}</span>
          </Button>
          <Input
            ref={searchInput}
            type="search"
            start={<Search aria-hidden className="hidden @min-[20rem]:block" />}
            clearLabel={t("Clear user search")}
            aria-label={t("Search users")}
            value={query}
            onValueChange={(value) => { setQuery(value); setPageOffset(0); }}
            placeholder={t("Search")}
            spellCheck={false}
          />
          <FilterMenu label="Filter by status" value={filter} onChange={(value) => { setFilter(value); setPageOffset(0); }}
            options={[{ value: "", label: "All statuses" }, ...["Initialized", "Pending", "Banned"].map((label) => ({ value: label, label }))]} compact />
          <Button ref={bootstrapTrigger} type="button" aria-label={t("New user")} className="px-2 @min-[20rem]:px-3 @sm:px-4" onClick={() => setBootstrapOpen(true)}>
            <Plus className="h-4 w-4" aria-hidden />
            <span className="hidden @sm:inline">{t("New user")}</span>
          </Button>
        </div>
      }
    >
      <div className="panel flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl sm:rounded-2xl">
        {usersError && showTable ? (
          <p role="alert" title={t(usersError)} className="shrink-0 truncate px-3 pt-2 text-sm text-destructive">
            {t(usersError)}
          </p>
        ) : null}
        <div ref={rosterRegion} tabIndex={-1} role="region" aria-label={t("User directory")} aria-busy={usersBusy} className="relative min-h-0 flex-1 [container-type:size]">
          {showTable ? (
            <table className={rosterTableClass}>
              <caption className="sr-only">{t("User directory")}</caption>
              <UserRosterHeader sort={sort} onSort={pageSort} />
              <tbody className={rosterBodyClass}>
                {showUsersSkeleton ? (
                  Array.from({ length: 6 }, (_, i) => <tr key={i} aria-hidden="true">
                    {userColumns.map((col) => <td key={col.label} className={col.className}>
                      <div className="flex h-8 items-center"><Skeleton className={col.label === "User" ? "h-4 w-44" : "h-4 w-14"} /></div>
                    </td>)}
                    <td><Skeleton className="ml-auto h-7 w-20" /></td>
                  </tr>)
                ) : visibleUsers.map((user) => (
                  <UserRosterRow
                    key={user.userId}
                    user={user}
                    scrollableEmail={rosterLayout?.scrollableEmails.has(user.email?.trim() ?? "")}
                    canManage={user.userId !== signedInUser?.userId}
                    deleting={Boolean(pendingActions[`user-delete:${user.userId}`])}
                    changingBan={Boolean(pendingActions[`user-ban:${user.userId}`])}
                    onView={(trigger) => openUser(user.userId, trigger)}
                    onDelete={(trigger) => void deleteUser(user, trigger)}
                    onChangeBan={(trigger) => void changeUserBan(user, trigger)}
                  />
                ))}
              </tbody>
            </table>
          ) : usersError ? (
            <InlineError message={usersError} />
          ) : (
            <EmptyState title={search || filter ? "No matching users" : "No users"} />
          )}
          {matches.length > 0 ? (
            <div aria-hidden="true" className="pointer-events-none invisible absolute inset-0 overflow-clip">
              {/* Share column widths with the visible table without mounting a menu per record. */}
              <table ref={rosterMeasurements} className={rosterTableClass}>
                <UserRosterHeader sort={sort} />
                <tbody className={rosterBodyClass}>
                  {matches.map((user) => (
                    <tr key={user.userId} className="whitespace-nowrap">
                      <UserRosterIdentity label={userPrimaryLabel(user)} wrap={Boolean(user.email?.trim())} />
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
        {matches.length > 0 ? (
          <nav aria-label={t("User pagination")} className="flex flex-none flex-wrap items-center justify-between gap-1 border-t px-2 py-2 text-[13px] sm:px-5 sm:py-3 [@media(max-height:560px)]:py-1">
            <p role="status" className="tabular-nums text-muted-foreground">
              {t("{0}–{1} of {2}", pageStart + 1, pageStart + visibleUsers.length, matches.length)}
            </p>
            <div className="flex items-center gap-2">
              <Button type="button" size="sm" variant="secondary" className="size-8 px-0!" aria-label={t("Previous page")} disabled={pageIndex === 0} onClick={() => setPageOffset(pageStarts?.[pageIndex - 1] ?? 0)}>
                <ChevronLeft aria-hidden />
              </Button>
              <span className="tabular-nums">{t("Page {0} of {1}", pageIndex + 1, pageCount)}</span>
              <Button type="button" size="sm" variant="secondary" className="size-8 px-0!" aria-label={t("Next page")} disabled={nextPageIndex < 0} onClick={() => setPageOffset(pageStarts?.[nextPageIndex] ?? pageStart)}>
                <ChevronRight aria-hidden />
              </Button>
            </div>
          </nav>
        ) : null}
      </div>

      <FormDialog
        title={t("New user")}
        open={bootstrapOpen}
        busy={Boolean(pendingActions.bootstrap)}
        finalFocus={() => bootstrapTrigger.current}
        onOpenChange={(open) => { setBootstrapOpen(open); if (!open) setBootstrapUserId(""); }}
      >
        <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void bootstrapUser(); }}>
          <label className="field">{t("Telegram user ID")}
          <Input
            aria-label={t("Telegram user ID")}
            value={bootstrapUserId}
            onValueChange={setBootstrapUserId}
            placeholder="123456789"
            inputMode="numeric"
            spellCheck={false}
          />
          </label>
          <Button type="submit" disabled={!bootstrapUserId.trim() || Boolean(pendingActions.bootstrap)}>
            {pendingActions.bootstrap ? t("Initializing…") : t("Bootstrap")}
          </Button>
        </form>
      </FormDialog>

      <FormDialog
        title={selectedUserLabel || t("User details")}
        open={selectedUserId !== null}
        onOpenChange={(open) => { if (!open) closeUser(); }}
        finalFocus={() => detailTrigger.current?.isConnected ? detailTrigger.current : rosterRegion.current}
        wide
      >
        <div className="space-y-6">
          {detailError ? (
            <div className="space-y-3">
              <InlineError message={detailError} />
              {selectedUserId !== null ? (
                <Button type="button" variant="secondary" onClick={() => void refreshDetail(selectedUserId, { keepVisible: true })}>
                  <RefreshCw aria-hidden="true" /> {t("Retry")}
                </Button>
              ) : null}
            </div>
          ) : null}
          {showDetailSkeleton ? (
            <UserDetailSkeleton />
          ) : detail && detail.user.userId === selectedUserId ? (
            <>
              <ContentSection
                title="Overview" icon={<UserRoundCheck />}
                action={
                  <div className="flex flex-wrap items-center gap-2">
                    <Status value={userState(detail.user)} />
                    <Badge tone="default">{t("{0} agents", detail.user.agentCount)}</Badge>
                    <Badge tone="default">{t("{0} channels", detail.user.channelCount)}</Badge>
                  </div>
                }
              >
                <div className="grid min-w-0 gap-x-4 gap-y-5 rounded-xl border bg-canvas/60 p-4 @xs:grid-cols-2 @2xl:grid-cols-3">
                  <Fact label="Username" value={detail.user.username || "—"} />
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
                  <Fact label="24h tokens" value={formatCompact(detail.user.usage24h.totalTokens)} mono />
                  <Fact label="Total tokens" value={formatCompact(detail.user.usageTotal.totalTokens)} mono />
                  <Fact label="Agent limit" value={userAgentLimitDetail(detail.user)} />
                  <Fact label="Current agent" value={currentUserAgent(detail.user) || "—"} mono />
                  <Fact label="Current channel" value={detail.user.currentChannel?.name || detail.user.currentChannelId || t("gateway")} />
                  <Fact label="Current model" value={currentUserModel(detail.user) || "—"} mono />
                  <Fact label="Ready channels" value={`${detail.user.readyChannelCount}/${detail.user.channelCount}`} />
                  <Fact label="Sessions" value={formatInt(detail.user.sessionCount)} />
                  <Fact label="Last active" value={formatRelative(detail.user.lastActiveMs)} />
                </div>
                <Disclosure label={t("Account identifiers")} className="mt-3">
                  <div className="info-grid">
                    <Fact label="User ID" value={String(detail.user.userId)} mono />
                    <Fact label="Private chat" value={detail.user.privateChatKey || "—"} mono />
                    <Fact label="Current session" value={detail.user.currentSessionId || "—"} mono />
                  </div>
                </Disclosure>
              </ContentSection>

              <ContentSection title="Agent creation limit" icon={<SlidersHorizontal />}>
                <form
                  className="grid gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void saveUserAgentLimit(false);
                  }}
                >
                  <div className="grid items-end gap-2 @3xl:grid-cols-[minmax(0,1fr)_auto_auto]">
                    <Input
                      aria-label={t("Agent creation limit")}
                      value={agentLimitDraft}
                      onValueChange={setAgentLimitDraft}
                      placeholder={t("Default {0}", detail.user.limits?.defaultMaxAgents ?? detail.user.limits?.maxAgents ?? 20)}
                      inputMode="numeric"
                      type="number"
                      min={1}
                      step={1}
                    />
                    <Button type="submit" variant="secondary" disabled={savingAgentLimit || !agentLimitDraft.trim()}>
                      <SlidersHorizontal className="h-4 w-4" />
                      {savingAgentLimit ? t("Saving…") : t("Save limit")}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={savingAgentLimit || !detail.user.limits?.maxAgentsOverride}
                      onClick={() => void saveUserAgentLimit(true)}
                    >
                      <RotateCcw className="h-4 w-4" />
                      {t("Reset")}
                    </Button>
                  </div>
                </form>
              </ContentSection>

              <div className="grid gap-6">
                <ContentSection
                  icon={<Bot />}
                  title="Agents"
                  action={
                    <Button
                      ref={newAgentTrigger}
                      type="button"
                      variant={agentComposerOpen ? "default" : "secondary"}
                      aria-expanded={agentComposerOpen}
                      aria-haspopup="dialog"
                      onClick={() => setAgentComposerOpen(true)}
                    >
                      <Plus className="h-4 w-4" />
                      {t("New agent")}
                    </Button>
                  }
                >
                  <div className="grid gap-4">
                    <FormDialog title={t("Create agent")} open={agentComposerOpen}
                      onOpenChange={setAgentComposerOpen} busy={pendingActions["create-agent"]}>
                      <form
                        className="grid gap-3 p-1"
                        onSubmit={(event) => {
                          event.preventDefault();
                          void createAgent();
                        }}
                      >
                        <div className="grid gap-2">
                          <label className="text-sm font-medium text-foreground" htmlFor="new-agent-name">{t("Agent name")}</label>
                          <div className="grid gap-2">
                            <Input
                              id="new-agent-name"
                              value={newAgentName}
                              onValueChange={setNewAgentName}
                              placeholder={t("new-agent")}
                            />
                            <Button type="submit" disabled={pendingActions["create-agent"] || !newAgentName.trim()}>
                              <Plus className="h-4 w-4" />
                              {t("Create agent")}
                            </Button>
                          </div>
                        </div>
                      </form>
                    </FormDialog>

                    {detail.agents.length ? detail.agents.map((agent) => {
                      const isCurrent = detail.user.currentAgentId === agent.agentId;
                      const state = agentProvisioningState(agent);
                      return (
                        <article key={agent.agentId} className="min-w-0 rounded-xl border p-4 wrap-anywhere">
                          <div className="grid min-w-0 items-start gap-4 @md:grid-cols-[minmax(0,1fr)_auto]">
                            <div className="min-w-0">
                              <div className="flex min-w-0 flex-wrap items-center gap-2">
                                <div className="min-w-0 truncate font-medium text-foreground">{agent.shortName || agent.agentId}</div>
                                {isCurrent ? <Badge tone="primary">{t("Current")}</Badge> : agent.isDefault ? <Badge tone="default">{t("Main agent")}</Badge> : null}
                                <Status value={state} />
                              </div>
                              <div className="mt-2 grid gap-1 text-xs leading-5 text-muted-foreground">
                                <span>
                                  {t("session")} <code className="font-mono">{agent.sessionId || "—"}</code>
                                </span>
                                <span>{t("created")} {formatWhen(agent.createdAtMs)}</span>
                              </div>
                              {agent.provisioningError ? (
                                <div className="mt-2 text-xs leading-5 text-destructive">{agent.provisioningError}</div>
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
                                  {pendingActions[`agent-use:${agent.agentId}`] ? t("Switching…") : t("Use")}
                                </Button>
                              ) : null}
                              {state === "failed" ? (
                                <Button type="button" variant="secondary" onClick={() => void retryAgent(agent)}>
                                  <RefreshCw className="h-4 w-4" />
                                  {t("Retry")}
                                </Button>
                              ) : null}
                              <RelatedRecordDetails
                                title={agent.shortName || agent.agentId}
                                deletion={{
                                  label: "Delete agent",
                                  disabled: !agent.isOwner || Boolean(pendingActions[`agent-delete:${agent.agentId}`]),
                                  onSelect: (trigger) => void deleteAgent(agent, trigger ?? undefined),
                                }}
                              >
                                <div className="grid gap-4">
                                  <div className="grid gap-3 @md:grid-cols-2">
                                    <Fact label="Agent ID" value={agent.agentId} mono />
                                    <Fact label="Session" value={agent.sessionId || "—"} mono />
                                    <Fact label="Updated" value={formatWhen(agent.provisioningUpdatedAtMs || agent.lastReadyAtMs)} />
                                  </div>
                                  {!agent.isDefault ? (
                                    <label className="grid gap-2">
                                      <span className="text-sm font-medium text-foreground">{t("Display name")}</span>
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
                                          {t("Rename")}
                                        </Button>
                                      </div>
                                    </label>
                                  ) : null}

                                  <div className="grid gap-2">
                                    <Select
                                      label={t("Default model")}
                                      value={modelDraftByAgent[agent.agentId] ?? agent.model ?? ""}
                                      onValueChange={(model) => setModelDraftByAgent((prev) => ({ ...prev, [agent.agentId]: model }))}
                                      options={availableModels.length
                                        ? availableModels.map((model) => ({ value: model, label: model }))
                                        : [{ value: agent.model || "", label: agent.model || "gpt-5.5" }]}
                                      placeholder={t("Select a model")}
                                    />
                                    <Button type="button" variant="secondary" size="lg" onClick={() => void saveAgentModel(agent)}>
                                      <Bot className="h-4 w-4" />
                                      {t("Save model")}
                                    </Button>
                                  </div>

                                </div>
                              </RelatedRecordDetails>
                            </div>
                          </div>
                        </article>
                      );
                    }) : (
                      <EmptyState title="No agents" />
                    )}
                  </div>
                </ContentSection>

                <ContentSection
                  icon={<RadioTower />}
                  title="Channels"
                  action={
                    <Button
                      type="button"
                      variant={channelComposerOpen ? "default" : "secondary"}
                      aria-expanded={channelComposerOpen}
                      aria-haspopup="dialog"
                      onClick={() => setChannelComposerOpen(true)}
                    >
                      <Plus className="h-4 w-4" />
                      {t("New channel")}
                    </Button>
                  }
                >
                  <div className="grid gap-4">
                    <FormDialog title={t("Create channel")} open={channelComposerOpen}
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
                            <span className="text-sm font-medium text-foreground">{t("Channel name")}</span>
                            <Input
                              value={newChannelName}
                              onValueChange={setNewChannelName}
                              placeholder={t("provider")}
                            />
                          </label>
                          <label className="grid gap-2">
                            <span className="text-sm font-medium text-foreground">{t("Base URL")}</span>
                            <Input
                              value={newChannelBaseUrl}
                              onValueChange={setNewChannelBaseUrl}
                              placeholder="https://provider/v1"
                              type="url"
                            />
                          </label>
                          <label className="grid gap-2 @lg:col-span-2">
                            <span className="text-sm font-medium text-foreground">{t("API key")}</span>
                            <Input
                              value={newChannelApiKey}
                              onValueChange={setNewChannelApiKey}
                              placeholder={t("api key")}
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
                            {t("Create channel")}
                          </Button>
                        </div>
                      </form>
                    </FormDialog>

                    {detail.channels.channels.length ? detail.channels.channels.map((channel) => (
                        <article key={channel.channelId} className="min-w-0 rounded-xl border p-4 wrap-anywhere">
                          <div className="grid min-w-0 items-start gap-4 @md:grid-cols-[minmax(0,1fr)_auto]">
                            <div className="min-w-0">
                              <div className="flex min-w-0 flex-wrap items-center gap-2">
                                <div className="min-w-0 truncate font-medium text-foreground">{channel.name}</div>
                                {channel.selected ? <Badge tone="primary">{t("Selected")}</Badge> : null}
                                {channel.disabledByAdmin ? (
                                  <Badge tone="warning">{t("Blocked")}</Badge>
                                ) : channel.ready ? (
                                  <Badge tone="success">{t("Ready")}</Badge>
                                ) : (
                                  <Badge tone="warning">{t("Needs setup")}</Badge>
                                )}
                              </div>
                              <div className="mt-2 text-xs leading-5 text-muted-foreground">
                                {channel.baseUrl || t("Gateway-managed channel")}
                                {channel.apiKeyMasked ? t(" · key {0}", channel.apiKeyMasked) : ""}
                              </div>
                              <div className="mt-1 grid gap-1 text-xs leading-5 text-muted-foreground">
                                {channel.channelId === "gateway" ? (
                                  <span>{t("gateway access")} {t(gatewayAccessBadge(channel).label)}</span>
                                ) : null}
                                {channel.isBuiltin ? <span>{channel.builtinKind || t("builtin")}</span> : null}
                              </div>
                              {!channel.ready && channel.reason ? (
                                <div className="mt-2 text-xs leading-5 text-warning">{channel.reason}</div>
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
                                  {pendingActions[`channel-select:${channel.channelId}`] ? t("Switching…") : t("Select")}
                                </Button>
                              ) : null}
                              <RelatedRecordDetails title={channel.name || channel.channelId}
                              onClose={() => setChannelKeyDraftById((drafts) => ({ ...drafts, [channel.channelId]: "" }))}>
                                <div className="grid gap-4">
                                  <div className="grid gap-3 @md:grid-cols-2">
                                    <Fact label="Channel ID" value={channel.channelId} mono />
                                    <Fact label="Base URL" value={channel.baseUrl || t("Gateway-managed channel")} mono />
                                    <Fact label="Status" value={channel.disabledByAdmin ? t("Blocked") : channel.ready ? t("Ready") : channel.reason || t("Needs setup")} />
                                    <Fact label="Stored API key" value={channel.apiKeyMasked || (channel.hasApiKey ? t("Set") : t("None"))} mono />
                                  </div>
                                  {channel.canRename ? (
                                    <label className="grid gap-2">
                                      <span className="text-sm font-medium text-foreground">{t("Display name")}</span>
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
                                          {t("Rename")}
                                        </Button>
                                      </div>
                                    </label>
                                  ) : null}

                                  {channel.canSetKey ? (
                                    <label className="grid gap-2">
                                      <span className="text-sm font-medium text-foreground">{t("API key")}</span>
                                      <div className="grid items-center gap-2 @lg:grid-cols-[minmax(0,1fr)_auto]">
                                        <Input
                                          value={channelKeyDraftById[channel.channelId] ?? ""}
                                          onChange={(event) =>
                                            setChannelKeyDraftById((prev) => ({ ...prev, [channel.channelId]: event.target.value }))
                                          }
                                          placeholder={channel.apiKeyMasked ? t("Replace existing key") : t("Set API key")}
                                          type="password"
                                        />
                                        <Button
                                          type="button"
                                          variant="secondary"
                                          disabled={!channelKeyDraftById[channel.channelId]?.trim()}
                                          onClick={() => void setChannelKey(channel)}
                                        >
                                          <KeyRound className="h-4 w-4" />
                                          {t("Save key")}
                                        </Button>
                                      </div>
                                    </label>
                                  ) : null}

                                  <div className="flex flex-wrap items-center gap-2 border-t pt-4">
                                    {channel.canAdminToggleAccess
                                      ? gatewayAccessActions(channel).map((action) => (
                                          <Button
                                            key={`${channel.channelId}:${action.mode}`}
                                            type="button"
                                            variant={action.variant}
                                            disabled={Boolean(pendingActions[`channel-access:${channel.channelId}`])}
                                            onClick={() => void setBuiltinChannelAccess(channel, action.mode)}
                                          >
                                            {pendingActions[`channel-access:${channel.channelId}`] ? t("Saving…") : t(action.label)}
                                          </Button>
                                        ))
                                      : null}
                                    {channel.canClearKey ? (
                                      <Button type="button" variant="secondary" onClick={(event) => void clearChannelKey(channel, event.currentTarget)}>
                                        {t("Clear key")}
                                      </Button>
                                    ) : null}
                                    {channel.canDelete ? (
                                      <Button type="button" variant="destructive" onClick={(event) => void deleteChannel(channel, event.currentTarget)}>
                                        <Trash2 className="h-4 w-4" />
                                        {t("Delete channel")}
                                      </Button>
                                    ) : null}
                                  </div>
                                </div>
                              </RelatedRecordDetails>
                            </div>
                          </div>
                        </article>
                    )) : (
                      <EmptyState title="No channels" />
                    )}
                  </div>
                </ContentSection>
              </div>

              <ContentSection title="Usage" icon={<Activity />}>
                <RecentCalls events={detail.recentUsage} />
              </ContentSection>
            </>
          ) : null}
        </div>
      </FormDialog>
      {confirmDialog}
    </ConsoleShell>
  );
}

function RelatedRecordDetails({ title, onClose, deletion, children }: {
  title: string;
  onClose?: () => void;
  deletion?: React.ComponentProps<typeof RecordMenu>["deletion"];
  children: React.ReactNode;
}) {
  const [open, setOpen] = React.useState(false);
  const trigger = React.useRef<HTMLButtonElement | null>(null);

  return (
    <>
      <RecordMenu label={title} deletion={deletion} onView={(button) => {
        trigger.current = button;
        setOpen(true);
      }} />
      <FormDialog title={title} open={open} onOpenChange={(next) => {
        setOpen(next);
        if (!next) onClose?.();
      }} finalFocus={() => trigger.current} wide>
        {children}
      </FormDialog>
    </>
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

function UserRosterHeader({ sort, onSort }: { sort?: UserSort; onSort?: (column: number) => void }) {
  const t = useT();
  return <thead className="border-b bg-muted/60 text-left text-xs text-muted-foreground [&_th]:py-3 [&_th]:font-medium [&_th]:wrap-anywhere">
    <tr>
      {userColumns.map((column, i) => {
        const direction = sort?.column === i ? sort.direction : null;
        const Icon = direction === "asc" ? ArrowUp : direction === "desc" ? ArrowDown : ArrowUpDown;
        return <th key={column.label} scope="col" className={column.className}
          aria-sort={direction ? direction === "asc" ? "ascending" : "descending" : undefined}>
          <button type="button" className={cn("inline-flex min-h-9 items-center gap-1 -my-2 rounded hover:text-foreground", direction && "text-highlight")}
            tabIndex={onSort ? 0 : -1} aria-label={t("Sort by {0}", t(column.label))} onClick={() => onSort?.(i)}>
            {t(column.label)}<Icon aria-hidden className="size-3 shrink-0" />
          </button>
        </th>;
      })}
      <th scope="col" className="w-28 text-center @lg:w-32">{t("Actions")}</th>
    </tr>
  </thead>;
}

function UserRosterIdentity({ label, wrap, scrollable, onView }: { label: string; wrap: boolean; scrollable?: boolean; onView?: (button: HTMLButtonElement) => void }) {
  return (
    <th scope="row" className="py-2 text-left font-medium">
      <div className="flex min-h-8 items-center gap-2.5">
        <span aria-hidden="true" data-letter={label.slice(0, 1).toUpperCase()}
          className="hidden size-7 shrink-0 place-items-center rounded-full border border-primary/20 bg-primary/8 text-xs font-semibold text-highlight before:content-[attr(data-letter)] @xl:grid" />
        <button type="button" aria-haspopup="dialog" onClick={(event) => onView?.(event.currentTarget)}
          className={wrap
            ? "block min-w-0 text-left hover:text-highlight hover:underline max-h-[max(2rem,calc(100cqh_-_var(--roster-header-height,3rem)_-_1.125rem))] overflow-y-auto overscroll-contain whitespace-normal wrap-anywhere text-xs @sm:text-[13px] @min-[75rem]:text-sm"
            : "block truncate"}
          data-user-email={wrap ? "" : undefined}
          tabIndex={onView ? 0 : -1}
          data-scrollable={scrollable || undefined}
          title={scrollable || !wrap ? label : undefined}
        >
          {label}
        </button>
      </div>
    </th>
  );
}

function UserRosterRow({
  user, scrollableEmail, canManage, deleting, changingBan, onView, onDelete, onChangeBan,
}: {
  user: AdminUserSummary;
  scrollableEmail?: boolean;
  canManage: boolean;
  deleting: boolean;
  changingBan: boolean;
  onView: (trigger: HTMLButtonElement | null) => void;
  onDelete: (trigger?: HTMLButtonElement) => void;
  onChangeBan: (trigger: HTMLElement) => void;
}) {
  const label = userPrimaryLabel(user);
  const agent = currentUserAgent(user) || "—";
  const t = useT();
  const model = currentUserModel(user) || "—";
  const banLabel = t(user.banned ? "Unban" : "Ban");
  const sources = userSources(user);
  return (
    <tr className="whitespace-nowrap focus-within:bg-muted/70 hover:bg-muted/50">
      <UserRosterIdentity label={label} wrap={Boolean(user.email?.trim())} scrollable={scrollableEmail} onView={onView} />
      <td className={cn("text-xs font-medium", user.banned
        ? "text-destructive"
        : user.initialized ? "text-positive" : "text-warning")}>
        <span aria-hidden className="mr-1.5 hidden size-1.5 rounded-full bg-current align-middle @sm:inline-block" />
        {t(userState(user))}
      </td>
      <td className="hidden font-mono text-xs @lg:table-cell"><span className="block truncate" title={agent}>{agent}</span></td>
      <td className="hidden font-mono text-xs @lg:table-cell"><span className="block truncate" title={model}>{model}</span></td>
      <td className="hidden text-right tabular-nums @3xl:table-cell">{userAgentLimitLabel(user)}</td>
      <td className="hidden text-right tabular-nums @4xl:table-cell">{formatInt(user.sessionCount)}</td>
      <td className="hidden text-right tabular-nums @3xl:table-cell" title={formatInt(user.usage24h.totalTokens)}>{formatCompact(user.usage24h.totalTokens)}</td>
      <td className="hidden text-right text-xs text-muted-foreground @lg:table-cell" title={formatWhen(user.lastActiveMs)}>
        <span className="block truncate">{formatRelative(user.lastActiveMs)}</span>
      </td>
      <td className="hidden text-xs text-muted-foreground @5xl:table-cell">{t(sources || "—")}</td>
      <td>
        <div className="flex items-center justify-end gap-1">
          <Button
            type="button"
            size="sm"
            variant={user.banned ? "secondary" : "ghost"}
            aria-label={`${banLabel} ${label}`}
            disabled={!canManage || deleting}
            aria-disabled={changingBan || undefined}
            onClick={(event) => onChangeBan(event.currentTarget)}
          >
            {banLabel}
          </Button>
          <RecordMenu label={label} onView={onView} deletion={{
            label: deleting ? "Deleting…" : "Delete user",
            disabled: !canManage || deleting || changingBan,
            onSelect: (trigger) => onDelete(trigger ?? undefined),
          }} />
        </div>
      </td>
    </tr>
  );
}

function UserDetailSkeleton() {
  const t = useT();
  return (
    <div role="status" className="grid gap-3 @md:grid-cols-2">
      <span className="sr-only">{t("Loading user details")}</span>
      {Array.from({ length: 6 }, (_, index) => (
        <div key={index} aria-hidden="true" className="border-b py-2">
          <Skeleton className="h-3 w-24" />
          <Skeleton className="mt-3 h-5 w-40 max-w-full" />
        </div>
      ))}
    </div>
  );
}
