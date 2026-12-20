"use client";

import React from "react";
import { Activity, ArrowLeftRight, CircleDollarSign, Coins, ListFilter, RefreshCw, Users } from "lucide-react";
import { RecentCalls, TokenUsage } from "@/components/argus-ui/activity";

import { useAuth } from "@/components/admin-gate";
import { EmptyState, InlineError, ContentSection, Skeleton, Stat, MetricsSection } from "@/components/console-primitives";
import { ConsoleShell } from "@/components/console-shell";
import { Button, Input, Select } from "@/components/argus-ui/controls";
import {
  type AdminOverviewResponse,
  type AdminUsageResponse,
  type AdminUserSummary,
  fetchAdminOverview,
  fetchAdminUsage,
  fetchAdminUsers,
} from "@/lib/admin";
import { formatCompact, formatInt, formatRelative, formatUsd, formatWhen } from "@/lib/format";
import { useGatewayWsUrlState } from "@/lib/gateway";
import { cn } from "@/lib/utils";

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

function usageUserLabel(user: Pick<AdminUserSummary, "userId" | "email" | "telegramProfile" | "privateChatKey">): string {
  const email = user.email?.trim();
  if (email) return email;
  const telegramIdentity = formatTelegramIdentity(user.telegramProfile);
  if (telegramIdentity) return telegramIdentity;
  const privateChatKey = String(user.privateChatKey || "").trim();
  if (privateChatKey) return `Private chat ${privateChatKey}`;
  return `ID ${user.userId}`;
}

export default function UsagePage() {
  const { user } = useAuth();

  if (!user?.isAdmin) return null;
  return <AdminUsagePage />;
}

function AdminUsagePage() {
  const [wsUrl] = useGatewayWsUrlState();
  const [overview, setOverview] = React.useState<AdminOverviewResponse | null>(null);
  const [users, setUsers] = React.useState<AdminUserSummary[]>([]);
  const [usage, setUsage] = React.useState<AdminUsageResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [overviewError, setOverviewError] = React.useState<string | null>(null);
  const [usersError, setUsersError] = React.useState<string | null>(null);
  const [usageError, setUsageError] = React.useState<string | null>(null);
  const [selectedUserId, setSelectedUserId] = React.useState<string>("");
  const [hours, setHours] = React.useState("24");
  const [limit, setLimit] = React.useState("100");

  const [filters, setFilters] = React.useState({ hours, limit, selectedUserId });
  const refresh = React.useCallback(async (current: () => boolean) => {
    if (!wsUrl.trim()) return;
    setLoading(true);
    setUsage(null);
    setOverviewError(null);
    setUsersError(null);
    setUsageError(null);
    const params = new URLSearchParams({ hours: filters.hours, limit: filters.limit });
    if (filters.selectedUserId) params.set("user_id", filters.selectedUserId);

    const [overviewResult, usersResult, usageResult] = await Promise.allSettled([
      fetchAdminOverview(wsUrl),
      fetchAdminUsers(wsUrl),
      fetchAdminUsage(wsUrl, params),
    ]);

    if (!current()) return;
    if (overviewResult.status === "fulfilled") {
      setOverview(overviewResult.value);
    } else {
      setOverview(null);
      setOverviewError((overviewResult.reason as Error)?.message || String(overviewResult.reason));
    }

    if (usersResult.status === "fulfilled") {
      setUsers(usersResult.value.users ?? []);
    } else {
      setUsers([]);
      setUsersError((usersResult.reason as Error)?.message || String(usersResult.reason));
    }

    if (usageResult.status === "fulfilled") {
      setUsage(usageResult.value);
    } else {
      const message = (usageResult.reason as Error)?.message || String(usageResult.reason);
      setUsage(null);
      setUsageError(message);

    }

    setLoading(false);
  }, [filters, wsUrl]);

  React.useEffect(() => {
    if (!wsUrl.trim()) return;
    let current = true;
    void Promise.resolve().then(() => { if (current) return refresh(() => current); });
    return () => { current = false; };
  }, [refresh, wsUrl]);

  const selectedUser = React.useMemo(() => {
    const userId = Number(filters.selectedUserId);
    if (!Number.isFinite(userId) || userId <= 0) return null;
    return users.find((item) => item.userId === userId) ?? null;
  }, [filters.selectedUserId, users]);
  const usersById = React.useMemo(() => new Map(users.map((item) => [item.userId, item])), [users]);
  const selectedUserLabel = selectedUser ? usageUserLabel(selectedUser) : null;
  const labelForUserId = React.useCallback(
    (userId: number | null | undefined) => {
      if (!userId) return "—";
      const matchedUser = usersById.get(userId);
      return matchedUser ? usageUserLabel(matchedUser) : `ID ${userId}`;
    },
    [usersById],
  );

  const filteredSummary = usage?.summary;
  const showUsersSkeleton = loading && !users.length && !usersError;
  const showUsageSkeleton = loading && !usage && !usageError;
  const topUsers = [...users].sort((a, b) => b.usage24h.totalTokens - a.usage24h.totalTokens).slice(0, 8);
  const chooseAccount = (id: string) => {
    setSelectedUserId(id);
    setFilters((previous) => ({ ...previous, selectedUserId: id }));
  };
  const windowLabel = Number(filters.hours) ? `Last ${filters.hours}h` : "All time";
  return (
    <ConsoleShell title="Usage" actions={
      <Button variant="secondary" disabled={loading} onClick={() => setFilters({ ...filters })}>
        <RefreshCw className={cn(loading && "motion-safe:animate-spin")} /> Refresh
      </Button>
    }>
      <form className="panel grid min-w-0 grid-cols-2 items-end gap-3 p-4 @2xl:grid-cols-[minmax(0,1fr)_7rem_7rem_auto] @3xl:gap-5 @3xl:p-5"
        onSubmit={(event) => {
          event.preventDefault();
          setFilters({ selectedUserId, hours, limit });
        }}>
        <Select className="col-span-2 @2xl:col-span-1" label="Account" value={selectedUserId} onValueChange={setSelectedUserId}
          options={[{ value: "", label: "All users" }, ...users.map((item) => ({
            value: String(item.userId), label: usageUserLabel(item),
          }))]} />
        <label className="field">Hours (0 for all)
          <Input type="number" size="lg" min={0} required value={hours} onValueChange={setHours} inputMode="numeric" />
        </label>
        <label className="field">Row limit
          <Input type="number" size="lg" min={1} max={500} required value={limit} onValueChange={setLimit} inputMode="numeric" />
        </label>
        <Button type="submit" className="col-span-2 @2xl:col-span-1" size="lg" disabled={loading}><ListFilter />Apply filters</Button>
      </form>
      {overviewError && <InlineError message={overviewError} />}
      {usageError && <InlineError message={usageError} />}
      <MetricsSection title="Usage totals">
        {showUsageSkeleton ? [0,1,2,3].map((key) => <Skeleton key={key} className="h-28 rounded-xl" />) : <>
          <Stat label="Tokens" icon={<Coins />} value={filteredSummary ? formatCompact(filteredSummary.totalTokens) : "—"} tone="primary" />
          <Stat label="Requests" icon={<Activity />} value={filteredSummary ? formatInt(filteredSummary.requestCount) : "—"} />
          <Stat label="Input / output" icon={<ArrowLeftRight />} value={filteredSummary ? `${formatCompact(filteredSummary.inputTokens)} / ${formatCompact(filteredSummary.outputTokens)}` : "—"} />
          <Stat label="Est. cost" icon={<CircleDollarSign />} value={filteredSummary?.estimatedCostUsd != null ? formatUsd(filteredSummary.estimatedCostUsd) : "—"} />
        </>}
      </MetricsSection>
      <div className="grid min-w-0 gap-5 @4xl:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
        <ContentSection title="Token usage" subtitle={`${selectedUserLabel || (filters.selectedUserId ? "ID " + filters.selectedUserId : "All users")} · ${windowLabel}`}
          contentClassName="grid gap-4">
          {showUsageSkeleton ? <Skeleton className="h-56" /> : <TokenUsage summary={filteredSummary} />}
          <p className="text-xs text-muted-foreground">Last call · {formatWhen(filteredSummary?.lastAtMs)}</p>
        </ContentSection>
        <ContentSection title="Top users" icon={<Users />} subtitle="Tokens in the last 24 hours" action={
          filters.selectedUserId && <Button size="sm" variant="secondary" onClick={() => chooseAccount("")}>All users</Button>
        }>
          {usersError ? <InlineError message={usersError} /> : showUsersSkeleton ? <Skeleton className="h-56" /> : topUsers.length ? (
            <ul className="grid max-h-60 gap-1 overflow-auto p-1">
              {topUsers.map((item, index) => (
                <li key={item.userId} className="min-w-0">
                  <button className="grid w-full min-w-0 grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-2 rounded-lg px-2 py-2 text-left hover:bg-muted aria-pressed:bg-primary/10"
                    aria-pressed={String(item.userId) === filters.selectedUserId} onClick={() => chooseAccount(String(item.userId))}>
                    <span className="font-mono text-xs text-muted-foreground">{index + 1}</span>
                    <span className="grid min-w-0 gap-1">
                      <span className="text-[13px] font-medium wrap-anywhere">{usageUserLabel(item)}</span>
                      <span className="truncate text-xs text-muted-foreground">
                        {item.currentChannel?.name || item.currentChannelId || "Gateway"} · {item.currentModel || "Default model"} · {formatRelative(item.lastActiveMs)}
                      </span>
                      <span className="text-xs text-muted-foreground">{item.agentCount} agents · {item.channelCount} channels</span>
                    </span>
                    <span className="font-mono text-xs">{formatCompact(item.usage24h.totalTokens)}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : <EmptyState title="No users" />}
        </ContentSection>
      </div>
      <ContentSection title="Recent calls" subtitle={`${windowLabel} · ${formatInt(usage?.events.length)} rows${overview ? " · v" + overview.version : ""}`}>
        {usageError ? <EmptyState title="Usage unavailable" /> : <RecentCalls ownerLabel={labelForUserId} events={usage?.events ?? []} loading={showUsageSkeleton} />}
      </ContentSection>
    </ConsoleShell>
  );
}
