"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowUpRight, AtSign, Bot, Boxes, CircleDollarSign, Coins, Gauge, KeyRound, RefreshCw, Send, Server, WalletCards } from "lucide-react";
import { toast } from "@/components/argus-ui/notifications";

import { useAuth } from "@/components/admin-gate";
import { Badge, EmptyState, Fact, InlineError, ContentSection, Skeleton, Stat, MetricsSection } from "@/components/console-primitives";
import { ConsoleShell } from "@/components/console-shell";
import { Button, Input } from "@/components/argus-ui/controls";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { OrbitArt } from "@/components/argus-ui/orbit-art";
import { RecentCalls, TokenUsage } from "@/components/argus-ui/activity";
import { agentProvisioningLabel, agentProvisioningState, agentProvisioningTone } from "@/lib/agents";
import { formatCompact, formatInt, formatRelative, formatUsd } from "@/lib/format";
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

      const nextError = errors.length ? errors.join(" · ") : null;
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
  const keyCount = keysState?.keys.length ?? 0;
  const activeKeys = keysState?.counts.apiKeys ?? activeKeyCount(keysState);
  const readyAgents = agents.filter((agent) => agentProvisioningState(agent) === "ready").length;
  const currentAgent = agentsState?.currentAgent ?? agents.find((agent) => agent.agentId === agentsState?.currentAgentId) ?? null;
  const accountLabel = user?.email || user?.username || `User ${user?.userId ?? "—"}`;
  const totalSummary = usageTotal?.summary;
  const recentSummary = usage24h?.summary;
  const recentEvents = usageTotal?.events?.length ? usageTotal.events : usage24h?.events ?? [];
  const quota = agentsState?.limits.monthlyTokenQuota ?? keysState?.limits.monthlyTokenQuota ?? null;
  const showSkeleton = loading && !agentsState && !keysState && !usage24h && !usageTotal;

  return (
    <ConsoleShell title="Dashboard" actions={
      <Button variant="secondary" onClick={() => void refresh({ notify: true })} disabled={loading || !wsUrl.trim()}>
        <RefreshCw className={cn(loading && "motion-safe:animate-spin")} /> Refresh
      </Button>
    }>
      {error && <InlineError message={error} />}
      <MetricsSection title="Activity overview">
        {showSkeleton ? Array.from({ length: 4 }, (_, index) => <Skeleton key={index} className="h-28 rounded-2xl" />) : <>
          <Stat label="Agents" icon={<Bot />} value={agentsState ? formatInt(agentCount) : "—"} />
          <Stat label="24h tokens" icon={<Gauge />} tone="primary" value={recentSummary ? formatCompact(recentSummary.totalTokens) : "—"} />
          <Stat label="Total tokens" icon={<Coins />} value={totalSummary ? formatCompact(totalSummary.totalTokens) : "—"} />
          <Stat label="Est. spend" icon={<CircleDollarSign />} value={totalSummary?.estimatedCostUsd != null ? formatUsd(totalSummary.estimatedCostUsd) : "—"} />
        </>}
      </MetricsSection>

      <div className="grid min-w-0 gap-5 @4xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <Tabs defaultValue="day" className="min-w-0">
          <ContentSection title="Token usage" className="h-full" action={
            <TabsList aria-label="Token usage period">
              <TabsTrigger value="day">24 hours</TabsTrigger>
              <TabsTrigger value="all">All time</TabsTrigger>
            </TabsList>
          }>
            {showSkeleton ? <Skeleton className="h-44" /> : <>
              <TabsContent value="day"><TokenUsage summary={recentSummary} /></TabsContent>
              <TabsContent value="all"><TokenUsage summary={totalSummary} /></TabsContent>
            </>}
          </ContentSection>
        </Tabs>
        <section aria-label="Current agent" className="relative isolate flex min-h-64 min-w-0 flex-col justify-between overflow-hidden rounded-2xl border bg-[#090a0d] p-5 text-white sm:p-6">
          <OrbitArt compact />
          <div className="absolute inset-0 -z-10 bg-linear-to-r from-black/70 via-black/35 to-transparent" />
          <div>
            <div className="mb-4 flex items-center gap-2 text-sm text-zinc-300"><Bot className="size-4" /> Current agent</div>
            {showSkeleton ? <Skeleton className="h-9 w-44 bg-white/10" /> : <>
              <h2 className="max-w-[78%] text-2xl font-semibold tracking-tight">{currentAgent?.shortName || currentAgent?.agentId || "No agent selected"}</h2>
              {currentAgent && <p className="mt-2 max-w-[72%] font-mono text-xs text-zinc-300">{currentAgent.model || "Default model"}</p>}
            </>}
          </div>
          <Link href="/agents" prefetch={false} className="mt-5 inline-flex h-9 w-fit items-center gap-2 rounded-lg border border-white/20 bg-white/10 px-3 text-sm font-medium backdrop-blur hover:bg-white/15">Manage agents <ArrowUpRight className="size-4" /></Link>
        </section>
      </div>

      <div className="grid min-w-0 gap-5 @4xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <ContentSection title="Agents" action={<Link className="text-action" prefetch={false} href="/agents">View all <ArrowUpRight className="size-4" /></Link>}>
          {showSkeleton ? <Skeleton className="h-32" /> : agents.length ? <ul className="record-stack">
            {agents.slice(0, 6).map((agent) => (
              <li key={agent.agentId} className="record-item">
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <span className="icon-box"><Bot /></span>
                  <div className="min-w-0">
                    <p className="font-medium">{agent.shortName || agent.agentId}</p>
                    <p className="mt-0.5 font-mono text-xs text-muted-foreground">{[agent.model, agent.agentId, agent.sessionId].filter(Boolean).join(" · ")}</p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {agent.lastReadyAtMs && <span className="text-xs text-muted-foreground">{formatRelative(agent.lastReadyAtMs)}</span>}
                  {agent.agentId === agentsState?.currentAgentId && <Badge tone="primary">current</Badge>}
                  <Badge tone={agentProvisioningTone(agent)}>{agentProvisioningLabel(agent)}</Badge>
                </div>
              </li>
            ))}
          </ul> : <EmptyState title="No agents" body="Create an agent to start your first session." icon={<Bot />} />}
        </ContentSection>
        <ContentSection title="Capacity" icon={<Boxes />} contentClassName="grid gap-4">
          <Capacity icon={<Bot />} label="Ready agents" used={agentsState ? readyAgents : null} limit={agentsState ? agentCount : null} />
          <Capacity icon={<Server />} label="Managed sessions" used={agentsState ? sessionCount : null} limit={agentsState?.limits.maxManagedSessions} />
          <Capacity icon={<KeyRound />} label="Active keys" used={keysState ? activeKeys : null} limit={keysState?.limits.maxApiKeys} />
          <Capacity icon={<WalletCards />} label="Monthly quota" used={quota} />
        </ContentSection>
      </div>
      <ContentSection title="Recent calls">
        <RecentCalls events={recentEvents} loading={showSkeleton} />
      </ContentSection>
      <ContentSection title="Account" action={
        <Button variant="secondary" onClick={() => void handleTelegramLink()} disabled={telegramLinkBusy || !wsUrl.trim()}>
          <Send className={cn(telegramLinkBusy && "motion-safe:animate-pulse")} />
          {telegramLinkState?.linked ? "Open Telegram" : "Connect Telegram"}
        </Button>
      }>
        <div className="grid min-w-0 grid-cols-2 gap-4 @3xl:grid-cols-3 @5xl:grid-cols-6">
          <Fact label="User" value={accountLabel} />
          <Fact label="Login" value={user?.username || String(user?.userId || "—")} mono />
          <Fact label="Email" value={user?.email || "—"} />
          <Fact label="Role" value={user?.isAdmin ? "Admin" : "User"} />
          <Fact label="Telegram" value={telegramLinkLabel(telegramLinkState)} />
          <Fact label="API keys" value={keysState ? `${formatInt(activeKeys)} active / ${formatInt(keyCount)} total` : "—"} />
        </div>
        {!user?.email && <form className="mt-4 flex max-w-lg flex-wrap gap-2" onSubmit={handleEmailBind}>
          <Input type="email" required aria-label="Email address" className="min-w-40 flex-1" value={emailDraft} onValueChange={setEmailDraft} placeholder="name@example.com" />
          <Button type="submit" disabled={emailBusy}><AtSign />{emailBusy ? "Saving…" : "Bind email"}</Button>
        </form>}
      </ContentSection>
    </ConsoleShell>
  );
}

function Capacity({ icon, label, used, limit }: {
  icon: React.ReactNode;
  label: string;
  used?: number | null;
  limit?: number | null;
}) {
  return <div className="flex min-w-0 items-center justify-between gap-3 text-[13px]">
    <span className="flex items-center gap-2.5 text-muted-foreground [&_svg]:size-4">{icon}{label}</span>
    <span className="font-mono text-xs font-medium">
      {used == null ? "—" : formatInt(used)}
      {limit != null && <span className="text-muted-foreground"> / {formatInt(limit)}</span>}
    </span>
  </div>;
}
