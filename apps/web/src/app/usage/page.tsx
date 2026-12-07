"use client";

import React from "react";
import { toast } from "@/components/argus-ui/notifications";

import { useAuth } from "@/components/admin-gate";
import { Badge, EmptyState, Fact, InlineError, ContentSection, RecordField, Skeleton, Stat, MetricsSection } from "@/components/console-primitives";
import { ConsoleShell } from "@/components/console-shell";
import { Input, Select } from "@/components/argus-ui/controls";
import { EntityOption } from "@/components/argus-ui/entity-option";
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
  const [loading, setLoading] = React.useState(false);
  const [overviewError, setOverviewError] = React.useState<string | null>(null);
  const [usersError, setUsersError] = React.useState<string | null>(null);
  const [usageError, setUsageError] = React.useState<string | null>(null);
  const [selectedUserId, setSelectedUserId] = React.useState<string>("");
  const [hours, setHours] = React.useState("24");
  const [limit, setLimit] = React.useState("100");

  const refresh = React.useCallback(async (opts?: { notify?: boolean }) => {
    if (!wsUrl.trim()) return;
    setLoading(true);
    setOverviewError(null);
    setUsersError(null);
    setUsageError(null);

    const params = new URLSearchParams();
    const trimmedUserId = selectedUserId.trim();
    const trimmedHours = hours.trim();
    const trimmedLimit = limit.trim();
    if (trimmedUserId) params.set("user_id", trimmedUserId);
    if (trimmedHours) params.set("hours", trimmedHours);
    if (trimmedLimit) params.set("limit", trimmedLimit);

    const [overviewResult, usersResult, usageResult] = await Promise.allSettled([
      fetchAdminOverview(wsUrl),
      fetchAdminUsers(wsUrl),
      fetchAdminUsage(wsUrl, params),
    ]);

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
      if (opts?.notify) {
        toast.error(message);
      }
    }

    setLoading(false);
  }, [hours, limit, selectedUserId, wsUrl]);

  React.useEffect(() => {
    if (!wsUrl.trim()) return;
    const run = async () => {
      await Promise.resolve();
      await refresh({ notify: false });
    };
    void run();
  }, [refresh, wsUrl]);

  const selectedUser = React.useMemo(() => {
    const userId = Number(selectedUserId);
    if (!Number.isFinite(userId) || userId <= 0) return null;
    return users.find((item) => item.userId === userId) ?? null;
  }, [selectedUserId, users]);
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
  const usageUnavailable = Boolean(usageError && !loading && !usage);
  const usersUnavailable = Boolean(usersError && !loading && !users.length);

  return (
    <ConsoleShell title="Usage">
      <div className="grid gap-4">
        <ContentSection
          title={selectedUserLabel || "Global"}
          action={
            <div className="grid gap-3 @lg:grid-cols-[minmax(10rem,1fr)_6rem_6rem]">
              <Select
                label="Account"
                value={selectedUserId}
                options={[{ value: "", label: "All users" }, ...users.map((item) => ({
                  value: String(item.userId), label: usageUserLabel(item),
                }))]}
                onValueChange={(value) => {
                  setSelectedUserId(value);
                  setUsage(null);
                  setOverviewError(null);
                  setUsersError(null);
                  setUsageError(null);
                  setLoading(true);
                }}
              />
              <label className="grid gap-2 text-sm font-medium">Hours
                <Input size="lg" value={hours} onValueChange={setHours} inputMode="numeric" placeholder="Hours" />
              </label>
              <label className="grid gap-2 text-sm font-medium">Limit
                <Input size="lg" value={limit} onValueChange={setLimit} inputMode="numeric" placeholder="Limit" />
              </label>
            </div>
          }

        >
          <div className="grid gap-3 min-w-0 @lg:grid-cols-2">
            <Fact label="Account filter" value={selectedUserLabel || "All users"} />
            <Fact label="Window" value={hours.trim() ? `${hours.trim()}h` : "all"} />
            <Fact label="Rows" value={usageUnavailable ? "unavailable" : formatInt(usage?.events.length)} />
            <Fact label="Last" value={usageUnavailable ? "unavailable" : formatWhen(filteredSummary?.lastAtMs)} />
          </div>
        </ContentSection>

        {usageUnavailable ? (
          <ContentSection title="Usage unavailable">
            <InlineError message={usageError || "Usage ledger is unavailable."} />
          </ContentSection>
        ) : (
          <MetricsSection title="Usage totals">
            {showUsageSkeleton ? (
              <>
                {Array.from({ length: 4 }).map((_, index) => (
                  <div key={index} className="min-w-0 border-b border-black/10 py-3 dark:border-white/10">
                    <Skeleton className="h-3 w-24 rounded-full" />
                    <Skeleton className="mt-3 h-8 w-28" />
                    <Skeleton className="mt-3 h-3 w-full max-w-[14rem]" />
                  </div>
                ))}
              </>
            ) : (
              <>
                <Stat label="Filtered tokens" value={formatCompact(filteredSummary?.totalTokens)} tone="primary" />
                <Stat label="Filtered requests" value={formatInt(filteredSummary?.requestCount)} />
                <Stat
                  label="Input / output"
                  value={`${formatCompact(filteredSummary?.inputTokens)} / ${formatCompact(filteredSummary?.outputTokens)}`}
                />
                <Stat label="Est. cost" value={formatUsd(filteredSummary?.estimatedCostUsd)} />
              </>
            )}
          </MetricsSection>
        )}

        {!usageUnavailable ? (
          <div key={selectedUserId || "global"}>
          <div className="grid gap-6">
            <section className="space-y-4">
              <ContentSection title="Top users">
                {showUsersSkeleton ? (
                  <div className="space-y-3">
                    {Array.from({ length: 6 }).map((_, index) => (
                      <div key={index} className="border-l border-black/10 dark:border-white/10 px-3 py-2.5">
                        <Skeleton className="h-4 w-24 rounded-full" />
                        <Skeleton className="mt-3 h-3 w-40" />
                        <Skeleton className="mt-3 h-3 w-full" />
                      </div>
                    ))}
                  </div>
                ) : usersUnavailable ? (
                  <InlineError message={usersError || "Gateway user roster is unavailable."} />
                ) : users.length ? (
                  <ul className="grid gap-2">
                    {users.slice(0, 8).map((currentUser) => (
                      <EntityOption key={currentUser.userId} title={usageUserLabel(currentUser)}
                        detail={currentUser.currentChannel?.name || currentUser.currentChannelId || "gateway"}
                        selected={String(currentUser.userId) === selectedUserId}
                        onSelect={() => {
                          setSelectedUserId(String(currentUser.userId));
                          setUsage(null);
                          setOverviewError(null);
                          setUsersError(null);
                          setUsageError(null);
                          setLoading(true);
                        }}>
                        <Badge tone="default">{formatCompact(currentUser.usage24h.totalTokens)} tok</Badge>
                        <Badge tone="default">{currentUser.currentModel || "model pending"}</Badge>
                        <Badge tone="default">{currentUser.agentCount} agents</Badge>
                        <Badge tone="default">{currentUser.channelCount} channels</Badge>
                        <Badge tone="default">{formatRelative(currentUser.lastActiveMs)}</Badge>
                      </EntityOption>
                    ))}
                  </ul>
                ) : (
                  <EmptyState title="No users" />
                )}
              </ContentSection>
            </section>

            <section className="space-y-4">
              <ContentSection title="Recent calls" contentClassName="space-y-3">
                <div className="flex flex-wrap items-center gap-2 text-xs text-neutral-600 dark:text-neutral-400">
                  <Badge tone="default">{selectedUserLabel || "all users"}</Badge>
                  <Badge tone="default">{hours.trim() ? `${hours.trim()}h` : "all time"}</Badge>
                  <Badge tone="default">{formatInt(usage?.events.length)} rows</Badge>
                  {overview ? <Badge tone="default">v{overview.version}</Badge> : null}
                </div>

                {showUsageSkeleton ? (
                  <div className="space-y-3">
                    {Array.from({ length: 7 }).map((_, index) => (
                      <div key={index} className="grid gap-3 border-t border-black/10 py-3 first:border-t-0 dark:border-white/10">
                        {Array.from({ length: 7 }).map((__, cellIndex) => (
                          <Skeleton key={cellIndex} className="h-4 w-full" />
                        ))}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="min-w-0">
                    <ul className="grid min-w-0 text-sm">
                    {usage?.events.map((event) => (
                      <li
                        key={[
                          event.createdAtMs,
                          event.responseId || "",
                          event.sessionId || "",
                          event.agentId || "",
                          event.channelId || "",
                        ].join(":")}
                        className="border-t border-black/10 dark:border-white/10"
                      >
                        <dl className="grid min-w-0 gap-3 py-4 @md:grid-cols-2 @xl:grid-cols-3 @4xl:grid-cols-4">
                          <RecordField label="When" className="text-neutral-600 dark:text-neutral-400">{formatWhen(event.createdAtMs)}</RecordField>
                          <RecordField label="User">{labelForUserId(event.ownerUserId)}</RecordField>
                          <RecordField label="Agent" className="font-mono text-[12.5px]">{event.agentId || "—"}</RecordField>
                          <RecordField label="Channel">{event.channelName || event.channelId || "—"}</RecordField>
                          <RecordField label="Model" className="font-mono text-[12.5px]">{event.model || event.requestedModel || "—"}</RecordField>
                          <RecordField label="Tokens" className="font-medium">{formatInt(event.totalTokens)}</RecordField>
                          <RecordField label="Status">
                            <span
                              className={cn(
                                "inline-flex items-center rounded-md border px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.08em]",
                                event.error
                                  ? "border-red-600/36 dark:border-red-400/36 bg-red-600/10 text-red-700 dark:text-red-300"
                                  : "border-emerald-500/28 bg-emerald-500/10 text-emerald-400"
                              )}
                            >
                              {event.error ? event.error : event.status || "ok"}
                            </span>
                          </RecordField>
                        </dl>
                      </li>
                    ))}
                    </ul>
                    {!usage?.events.length ? (
                      <div className="px-4 py-8 text-center text-sm text-neutral-600 dark:text-neutral-400">No usage</div>
                    ) : null}
                  </div>
                )}
              </ContentSection>
            </section>
          </div>
          </div>
        ) : null}
      </div>
    </ConsoleShell>
  );
}
