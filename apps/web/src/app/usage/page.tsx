"use client";

import { translateNow, useLocale, useT } from "@/lib/i18n";
import React from "react";
import { Activity, CircleAlert, CircleDollarSign, Coins, Cpu, HardDrive, ListFilter, MemoryStick, RefreshCw, Server, Users } from "lucide-react";
import { measurement } from "@/components/argus-ui/resource-usage";
import { RecentCalls, TokenUsage } from "@/components/argus-ui/activity";

import { useAuth } from "@/components/admin-gate";
import { EmptyState, InlineError, ContentSection, Skeleton, Stat, MetricsSection } from "@/components/console-primitives";
import { ConsoleShell } from "@/components/console-shell";
import { Button, Input, Select } from "@/components/argus-ui/controls";
import {
  type AdminUsageResponse,
  type AdminUserSummary,
  type AdminUsersResponse,
  fetchAdminUsage,
  fetchAdminUsers,
} from "@/lib/admin";
import { formatCompact, formatInt, formatUsd } from "@/lib/format";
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

function usageUserLabel(user: Pick<AdminUserSummary, "userId" | "email" | "telegramProfile">): string {
  const email = user.email?.trim();
  if (email) return email;
  const telegramIdentity = formatTelegramIdentity(user.telegramProfile);
  if (telegramIdentity) return telegramIdentity;
  return `ID ${user.userId}`;
}

export default function UsagePage() {
  const { user } = useAuth();

  if (!user?.isAdmin) return null;
  return <AdminUsagePage />;
}

function AdminUsagePage() {
  const [wsUrl] = useGatewayWsUrlState();
  const t = useT();
  const locale = useLocale();
  const [totals, setTotals] = React.useState<AdminUsersResponse["sessionTotals"]>(null);
  const [users, setUsers] = React.useState<AdminUserSummary[]>([]);
  const [usage, setUsage] = React.useState<AdminUsageResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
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
    setUsersError(null);
    setUsageError(null);
    const params = new URLSearchParams({ hours: filters.hours, limit: filters.limit });
    if (filters.selectedUserId) params.set("user_id", filters.selectedUserId);

    const [usersResult, usageResult] = await Promise.allSettled([
      fetchAdminUsers(wsUrl),
      fetchAdminUsage(wsUrl, params),
    ]);

    if (!current()) return;
    setTotals(usersResult.status === "fulfilled" ? usersResult.value.sessionTotals : null);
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
  const windowLabel = Number(filters.hours) ? t("Last {0}h", Number(filters.hours)) : t("All time");
  const appliedLabel = selectedUserLabel || (filters.selectedUserId ? "ID " + filters.selectedUserId : t("All users"));
  return (
    <ConsoleShell title={t("Platform overview")} actions={
      <Button variant="secondary" disabled={loading} onClick={() => setFilters({ ...filters })}>
        <RefreshCw className={cn(loading && "motion-safe:animate-spin")} /> {t("Refresh")}
      </Button>
    }>
      <MetricsSection title="Current session resources">
        <Stat loading={loading} label="All sessions" icon={<Server />} tone="primary"
          value={totals ? formatInt(totals.sessionCount) : "—"} hint={t("Platform-wide · current")} />
        {([
          ["cpuMillicores", "CPU", Cpu],
          ["memoryBytes", "Memory", MemoryStick],
          ["diskBytes", "Disk", HardDrive],
        ] as const).map(([key, label, Icon]) => {
          const count = totals?.resourceSamples?.[key] ?? totals?.sessionCount;
          return <Stat key={key} loading={loading} label={label} icon={<Icon />}
            value={totals ? measurement(totals, key, locale) : "—"}
            hint={totals && count != null ? t("Measured {0} of {1} sessions", count, totals.sessionCount) : t("No measurement")} />;
        })}
      </MetricsSection>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-semibold">{t("Usage")}</h2>
        <span className="text-sm text-muted-foreground">{appliedLabel} · {windowLabel}</span>
      </div>
      <form className="panel grid min-w-0 grid-cols-2 items-end gap-3 p-4 @3xl:grid-cols-[minmax(0,1fr)_7.5rem_7rem_auto] @3xl:gap-5 @3xl:p-5"
        onSubmit={(event) => {
          event.preventDefault();
          setFilters({ selectedUserId, hours, limit });
        }}>
        <Select className="col-span-2 @3xl:col-span-1" label={t("Account")} value={selectedUserId} onValueChange={setSelectedUserId}
          options={[{ value: "", label: t("All users") }, ...users.map((item) => ({
            value: String(item.userId), label: usageUserLabel(item),
          }))]} />
        <label className="field">{t("Hours (0 for all)")}
          <Input type="number" size="lg" min={0} required value={hours} onValueChange={setHours} inputMode="numeric" />
        </label>
        <label className="field">{t("Row limit")}
          <Input type="number" size="lg" min={1} max={500} required value={limit} onValueChange={setLimit} inputMode="numeric" />
        </label>
        <div className="action-bar col-span-2 @3xl:col-span-1">
          <Button type="submit" size="lg" disabled={loading}><ListFilter />{t("Apply filters")}</Button>
          <Button variant="ghost" size="lg" disabled={loading} onClick={() => {
            setHours("24"); setLimit("100"); setSelectedUserId("");
            setFilters({ selectedUserId: "", limit: "100", hours: "24" });
          }}>{t("Reset")}</Button>
        </div>
      </form>
      {usageError && <InlineError message={usageError} />}
      <MetricsSection title="Usage totals">
        <Stat loading={showUsageSkeleton} label="Tokens" icon={<Coins />} value={filteredSummary ? formatCompact(filteredSummary.totalTokens) : "—"} tone="primary" />
        <Stat loading={showUsageSkeleton} label="Requests" icon={<Activity />} value={filteredSummary ? formatInt(filteredSummary.requestCount) : "—"} />
        <Stat loading={showUsageSkeleton} label="Errors" icon={<CircleAlert />} value={filteredSummary ? formatInt(filteredSummary.errorCount) : "—"} />
        <Stat loading={showUsageSkeleton} label="Est. cost" icon={<CircleDollarSign />} value={filteredSummary?.estimatedCostUsd != null ? formatUsd(filteredSummary.estimatedCostUsd) : "—"} />
      </MetricsSection>
      <div className="grid min-w-0 gap-5 @4xl:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
        <ContentSection title="Token usage">
          <TokenUsage summary={filteredSummary} loading={showUsageSkeleton} />
        </ContentSection>
        <ContentSection title="Top users" icon={<Users />} subtitle="Tokens in the last 24 hours" action={
          filters.selectedUserId && <Button size="sm" variant="secondary" onClick={() => chooseAccount("")}>{t("All users")}</Button>
        }>
          {usersError ? <InlineError message={usersError} /> : showUsersSkeleton ? <div className="grid gap-2">{[0,1,2,3,4].map((index) => <div key={index} className="flex h-9 items-center justify-between">
            <Skeleton className="h-4 w-52" /><Skeleton className="h-4 w-12" />
          </div>)}</div> : topUsers.length ? (
            <ul className="grid max-h-52 gap-1 overflow-auto p-1">
              {topUsers.map((item, index) => (
                <li key={item.userId} className="min-w-0">
                  <button className="grid w-full min-w-0 grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-2 rounded-lg px-2 py-2 text-left hover:bg-muted aria-pressed:bg-primary/10"
                    aria-pressed={String(item.userId) === filters.selectedUserId} onClick={() => chooseAccount(String(item.userId))}>
                    <span className="font-mono text-xs text-muted-foreground">{index + 1}</span>
                    <span className="text-[13px] font-medium wrap-anywhere">{usageUserLabel(item)}</span>
                    <span className="font-mono text-xs">{formatCompact(item.usage24h.totalTokens)}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : <EmptyState title="No users" />}
        </ContentSection>
      </div>
      <ContentSection title="Recent calls">
        {usageError ? <EmptyState title="Usage unavailable" /> : <RecentCalls ownerLabel={labelForUserId} events={usage?.events ?? []} loading={showUsageSkeleton} />}
      </ContentSection>
    </ConsoleShell>
  );
}
