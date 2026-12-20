"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowUpRight, AtSign, Bot, Boxes, CircleDollarSign, Coins, Gauge, KeyRound, RefreshCw, Send, Server, WalletCards } from "lucide-react";
import { toast } from "@/components/argus-ui/notifications";

import { useAuth } from "@/components/admin-gate";
import { Fact, InlineError, ContentSection, Skeleton, Stat, MetricsSection } from "@/components/console-primitives";
import { ConsoleShell } from "@/components/console-shell";
import { Button, Input } from "@/components/argus-ui/controls";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { OrbitArt } from "@/components/argus-ui/orbit-art";
import { RecentCalls, TokenUsage } from "@/components/argus-ui/activity";
import { useT } from "@/lib/i18n";
import { Status } from "@/components/argus-ui/status";
import { agentProvisioningState } from "@/lib/agents";
import { formatCompact, formatInt, formatUsd } from "@/lib/format";
import { useGatewayWsUrlState } from "@/lib/gateway";
import {
  fetchMyAgents,
  fetchMyDeveloperKeys,
  fetchMyTelegramLinkStatus,
  fetchMyUsage,
  createMyTelegramLink,
  updateMyEmail,
  type SelfAgentsResponse,
  type SelfDeveloperKeysResponse,
  type SelfTelegramLinkIssueResponse,
  type SelfTelegramLinkStatusResponse,
  type SelfUsageResponse,
} from "@/lib/self";
import { cn } from "@/lib/utils";

function activeKeyCount(keysState: SelfDeveloperKeysResponse | null): number {
  if (!keysState) return 0;
  return keysState.keys.filter((key) => key.active !== false && !key.revokedAtMs).length;
}

function telegramBotUrlFromIssue(issue: SelfTelegramLinkIssueResponse): string | null {
  const direct = String(issue.botUrl || "").trim();
  if (direct) return direct;
  return null;
}

function telegramLinkLabel(state: SelfTelegramLinkStatusResponse | null): string {
  if (!state) return "—";
  if (!state.linked) return "Not linked";
  const profile = state.link?.profile;
  if (profile?.username) return `@${profile.username}`;
  if (profile?.displayName) return profile.displayName;
  if (state.link?.telegramUserId) return `TG ${state.link.telegramUserId}`;
  return "Linked";
}

export default function DashboardPage() {
  const t = useT();
  const { user, refresh: refreshAuth } = useAuth();
  const [wsUrl] = useGatewayWsUrlState();
  const [agentsState, setAgentsState] = React.useState<SelfAgentsResponse | null>(null);
  const [keysState, setKeysState] = React.useState<SelfDeveloperKeysResponse | null>(null);
  const [telegramLinkState, setTelegramLinkState] = React.useState<SelfTelegramLinkStatusResponse | null>(null);
  const [telegramLinkBusy, setTelegramLinkBusy] = React.useState(false);
  const [emailDraft, setEmailDraft] = React.useState("");
  const [emailBusy, setEmailBusy] = React.useState(false);
  const [usage24h, setUsage24h] = React.useState<SelfUsageResponse | null>(null);
  const [usageTotal, setUsageTotal] = React.useState<SelfUsageResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  const refresh = React.useCallback(
    async (opts?: { notify?: boolean }) => {
      if (!wsUrl.trim()) return;
      setLoading(true);
      setError(null);

      const recentParams = new URLSearchParams({ hours: "24", limit: "6" });
      const totalParams = new URLSearchParams({ hours: "0", limit: "6" });
      const [agentsResult, keysResult, telegramLinkResult, recentUsageResult, totalUsageResult] = await Promise.allSettled([
        fetchMyAgents(wsUrl),
        fetchMyDeveloperKeys(wsUrl),
        fetchMyTelegramLinkStatus(wsUrl),
        fetchMyUsage(wsUrl, recentParams),
        fetchMyUsage(wsUrl, totalParams),
      ]);

      const errors: string[] = [];

      if (agentsResult.status === "fulfilled") {
        setAgentsState(agentsResult.value);
      } else {
        errors.push((agentsResult.reason as Error)?.message || String(agentsResult.reason));
      }

      if (keysResult.status === "fulfilled") {
        setKeysState(keysResult.value);
      } else {
        errors.push((keysResult.reason as Error)?.message || String(keysResult.reason));
      }

      if (telegramLinkResult.status === "fulfilled") {
        setTelegramLinkState(telegramLinkResult.value);
      } else {
        errors.push((telegramLinkResult.reason as Error)?.message || String(telegramLinkResult.reason));
      }

      if (recentUsageResult.status === "fulfilled") {
        setUsage24h(recentUsageResult.value);
      } else {
        errors.push((recentUsageResult.reason as Error)?.message || String(recentUsageResult.reason));
      }

      if (totalUsageResult.status === "fulfilled") {
        setUsageTotal(totalUsageResult.value);
      } else {
        errors.push((totalUsageResult.reason as Error)?.message || String(totalUsageResult.reason));
      }

      const nextError = errors.length ? [...new Set(errors)].join(" · ") : null;
      setError(nextError);
      if (opts?.notify) {
        if (nextError) toast.error(nextError);
        else toast.success("Refreshed");
      }
      setLoading(false);
    },
    [wsUrl],
  );

  React.useEffect(() => {
    if (!wsUrl.trim()) return;
    const run = async () => {
      await Promise.resolve();
      await refresh({ notify: false });
    };
    void run();
  }, [refresh, wsUrl]);

  const handleTelegramLink = React.useCallback(async () => {
    if (!wsUrl.trim()) return;
    setTelegramLinkBusy(true);
    try {
      const issue = await createMyTelegramLink(wsUrl);
      setTelegramLinkState(issue);
      const url = telegramBotUrlFromIssue(issue);
      if (!url) {
        toast.error("Telegram bot token is not configured or invalid. Configure it in Settings first.");
        return;
      }
      const opened = window.open(url, "_blank");
      if (opened) {
        opened.opener = null;
      } else {
        window.location.assign(url);
      }
    } catch (nextError) {
      toast.error((nextError as Error)?.message || String(nextError));
    } finally {
      setTelegramLinkBusy(false);
    }
  }, [wsUrl]);

  const handleEmailBind = React.useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const nextEmail = emailDraft.trim();
      if (!nextEmail) {
        toast.error("Enter an email address");
        return;
      }
      setEmailBusy(true);
      try {
        await updateMyEmail(wsUrl, { email: nextEmail });
        await refreshAuth();
        toast.success("Email bound");
      } catch (nextError) {
        toast.error((nextError as Error)?.message || String(nextError));
      } finally {
        setEmailBusy(false);
      }
    },
    [emailDraft, refreshAuth, wsUrl]
  );

  const agents = agentsState?.agents ?? [];
  const agentCount = agents.length;
  const sessionCount = agentsState?.counts.sessions ?? 0;
  const activeKeys = activeKeyCount(keysState);
  const readyAgents = agents.filter((agent) => agentProvisioningState(agent) === "ready").length;
  const currentAgent = agentsState?.currentAgent ?? agents.find((agent) => agent.agentId === agentsState?.currentAgentId) ?? null;
  const accountLabel = user?.email || user?.username || t("User {0}", user?.userId ?? "—");
  const totalSummary = usageTotal?.summary;
  const recentSummary = usage24h?.summary;
  const recentEvents = usageTotal?.events?.length ? usageTotal.events : usage24h?.events ?? [];
  const quota = agentsState?.limits.monthlyTokenQuota ?? keysState?.limits.monthlyTokenQuota ?? null;
  const showSkeleton = loading && !agentsState && !keysState && !usage24h && !usageTotal;

  return (
    <ConsoleShell title={t("Dashboard")} actions={
      <Button variant="secondary" onClick={() => void refresh({ notify: true })} disabled={loading || !wsUrl.trim()}>
        <RefreshCw className={cn(loading && "motion-safe:animate-spin")} /> {t("Refresh")}
      </Button>
    }>
      {error && <InlineError message={error} />}
      <MetricsSection title="Activity overview">
        <Stat loading={showSkeleton} label="Agents" icon={<Bot />} value={agentsState ? formatInt(agentCount) : "—"} />
        <Stat loading={showSkeleton} label="24h tokens" icon={<Gauge />} tone="primary" value={recentSummary ? formatCompact(recentSummary.totalTokens) : "—"} />
        <Stat loading={showSkeleton} label="Total tokens" icon={<Coins />} value={totalSummary ? formatCompact(totalSummary.totalTokens) : "—"} />
        <Stat loading={showSkeleton} label="Est. spend" icon={<CircleDollarSign />} value={totalSummary?.estimatedCostUsd != null ? formatUsd(totalSummary.estimatedCostUsd) : "—"} />
      </MetricsSection>
      <div className="grid min-w-0 gap-5 @4xl:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
        <div className="grid min-w-0 gap-4">
        <Tabs defaultValue="day" className="min-w-0">
          <ContentSection title="Token usage" className="h-full" action={
            <TabsList aria-label={t("Token usage period")}>
              <TabsTrigger value="day">{t("24 hours")}</TabsTrigger>
              <TabsTrigger value="all">{t("All time")}</TabsTrigger>
            </TabsList>
          }>
            <TabsContent value="day"><TokenUsage summary={recentSummary} loading={showSkeleton} /></TabsContent>
            <TabsContent value="all"><TokenUsage summary={totalSummary} loading={showSkeleton} /></TabsContent>
          </ContentSection>
        </Tabs>
        <ContentSection title="Account" action={
        <Button variant="secondary" onClick={() => void handleTelegramLink()} disabled={telegramLinkBusy || !wsUrl.trim()}>
          <Send className={cn(telegramLinkBusy && "motion-safe:animate-pulse")} />
          {telegramLinkState?.linked ? t("Open Telegram") : t("Connect Telegram")}
        </Button>
      }>
        <div className="grid min-w-0 gap-4 @xl:grid-cols-3">
          <Fact label="User" value={accountLabel} />
          <Fact label="Role" value={t(user?.isAdmin ? "Administrator" : "User")} />
          <Fact label="Telegram" value={telegramLinkState?.link ? telegramLinkLabel(telegramLinkState) : t(telegramLinkLabel(telegramLinkState))} />
        </div>
        {!user?.email && <form className="mt-4 flex max-w-lg flex-wrap gap-2" onSubmit={handleEmailBind}>
          <Input type="email" required aria-label={t("Email address")} className="min-w-40 flex-1" value={emailDraft} onValueChange={setEmailDraft} placeholder="name@example.com" />
          <Button type="submit" disabled={emailBusy}><AtSign />{emailBusy ? t("Saving…") : t("Bind email")}</Button>
        </form>}
      </ContentSection>
        </div>
        <div className="grid min-w-0 gap-4">
          <section aria-label={t("Current agent")} className="relative isolate flex min-h-40 min-w-0 flex-col justify-between overflow-hidden rounded-2xl border bg-[#090a0d] p-5 text-white">
            <OrbitArt compact />
            <div className="absolute inset-0 -z-10 bg-linear-to-r from-black/75 via-black/45 to-transparent" />
            <div>
              <div className="mb-2 flex items-center gap-2 text-[13px] text-zinc-300"><Bot className="size-4" /> {t("Current agent")}</div>
              {showSkeleton ? <Skeleton className="h-8 w-44 bg-white/10" /> : <>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="max-w-[78%] text-xl font-semibold tracking-tight wrap-anywhere">{!agentsState ? t("Agent list unavailable") : currentAgent?.shortName || currentAgent?.agentId || t("No agent selected")}</h2>
                  {currentAgent && <span className="dark"><Status value={agentProvisioningState(currentAgent)} /></span>}
                </div>
                {currentAgent && <p className="mt-1 max-w-[72%] font-mono text-xs wrap-anywhere text-zinc-300">{currentAgent.model || t("Default model")}</p>}
              </>}
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              {user?.isAdmin && <Link href="/workbench" prefetch={false} className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-primary px-3 text-[13px] font-semibold text-primary-foreground hover:brightness-110">
                {t("Open workbench")}<ArrowUpRight className="size-4" />
              </Link>}
              <Link href="/agents" prefetch={false} className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-white/20 bg-black/30 px-3 text-[13px] font-medium hover:bg-white/15">{t("Manage agents")}<ArrowUpRight className="size-4" /></Link>
            </div>
          </section>
        <ContentSection title="Capacity" icon={<Boxes />} className="p-4 sm:p-4 [&>header]:mb-3" contentClassName="grid gap-2">
          <Capacity loading={showSkeleton} href="/agents" icon={<Bot />} label="Ready agents" used={agentsState ? readyAgents : null} limit={agentsState ? agentCount : null} />
          <Capacity loading={showSkeleton} href="/my-sessions" icon={<Server />} label="Managed sessions" used={agentsState ? sessionCount : null} limit={agentsState?.limits.maxManagedSessions} />
          <Capacity loading={showSkeleton} href="/api-keys" icon={<KeyRound />} label="Active keys" used={keysState ? activeKeys : null} limit={keysState?.limits.maxApiKeys} />
          <Capacity loading={showSkeleton} href={user?.isAdmin ? "/usage" : undefined} icon={<WalletCards />} label="Monthly quota" used={quota} />
        </ContentSection>
        </div>
      </div>
      <ContentSection title="Recent calls" action={user?.isAdmin && <Link className="text-action" prefetch={false} href="/usage">{t("View usage")} <ArrowUpRight className="size-4" /></Link>}>
        {!showSkeleton && !usage24h && !usageTotal ? <InlineError message="Usage unavailable" /> : <RecentCalls events={recentEvents} loading={showSkeleton} />}
      </ContentSection>
    </ConsoleShell>
  );
}

function Capacity({ icon, label, used, limit, href, loading }: {
  icon: React.ReactNode;
  label: string;
  used?: number | null;
  limit?: number | null;
  href?: string;
  loading: boolean;
}) {
  const t = useT();
  return <div className="flex min-h-6 min-w-0 items-center justify-between gap-3 text-[13px]">
    {href ? <Link href={href} prefetch={false} className="flex items-center gap-2 text-muted-foreground hover:text-highlight hover:underline [&_svg]:size-4">
      {icon}{t(label)}<ArrowUpRight aria-hidden className="size-3!" />
    </Link> : <span className="flex items-center gap-2 text-muted-foreground [&_svg]:size-4">{icon}{t(label)}</span>}
    {loading ? <Skeleton className="h-4 w-14" /> : <span className="font-mono text-xs font-medium">
      {used == null ? "—" : formatInt(used)}
      {limit != null && <span className="text-muted-foreground"> / {formatInt(limit)}</span>}
    </span>}
  </div>;
}
