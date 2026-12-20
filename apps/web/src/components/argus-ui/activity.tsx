"use client";

import { BarChart3, RadioTower } from "lucide-react";
import { AnimatedValue, Badge, EmptyState, Fact, Skeleton } from "@/components/console-primitives";
import { AnimatedCircularProgressBar } from "@/components/magicui/animated-circular-progress-bar";
import { StripedPattern } from "@/components/magicui/striped-pattern";
import type { UsageEventEntry, UsageSummary } from "@/lib/admin";
import { formatInt, formatRelative, formatWhen } from "@/lib/format";

export function TokenUsage({ summary }: { summary?: UsageSummary }) {
  if (!summary) return <EmptyState title="Usage unavailable" icon={<BarChart3 />} />;
  const breakdown = [
    { label: "Input", value: summary.inputTokens, color: "var(--primary)" },
    { label: "Output", value: summary.outputTokens, color: "#818cf8" },
    { label: "Reasoning", value: summary.reasoningTokens, color: "#4bc5ae" },
  ];
  return (
    <div className="@container">
      <div className="grid items-center gap-6 @sm:grid-cols-[auto_minmax(0,1fr)]">
        <div className="flex items-center gap-4 @sm:flex-col @sm:gap-2">
          <div role="img" aria-label={summary.requestCount ? `${formatInt(summary.okCount)} successful requests of ${formatInt(summary.requestCount)}` : "No requests"}>
            {summary.requestCount > 0 ? (
              <AnimatedCircularProgressBar className="size-24 text-xl tracking-tight [&>span]:after:content-['%']"
                max={summary.requestCount} value={summary.okCount} gaugePrimaryColor="var(--primary)" gaugeSecondaryColor="var(--accent)" />
            ) : <div className="grid size-24 place-items-center rounded-full border-8 border-accent text-xl text-muted-foreground">—</div>}
          </div>
          <p className="text-xs font-medium text-muted-foreground">Success rate</p>
        </div>
        <div className="grid min-w-0 gap-3.5">
          {breakdown.map(({ label, value, color }) => (
            <div key={label} className="grid gap-1.5">
              <div className="flex items-center justify-between gap-3 text-[13px]">
                <span>{label}</span>
                <span className="font-mono text-xs text-muted-foreground"><AnimatedValue value={formatInt(value)} /></span>
              </div>
              <div className="relative h-1.5 overflow-hidden rounded-full bg-accent">
                <StripedPattern width={5} height={5} className="text-muted-foreground/30" />
                <div className="relative z-10 h-full rounded-full transition-[width] duration-500" style={{
                  width: `${100 * value / Math.max(summary.totalTokens, value, 1)}%`, background: color,
                }} />
              </div>
            </div>
          ))}
        </div>
      </div>
      <div className="mt-5 grid grid-cols-3 gap-2 border-t pt-4">
        <Fact label="Requests" value={formatInt(summary.requestCount)} />
        <Fact label="Errors" value={formatInt(summary.errorCount)} />
        <Fact label="Last call" value={formatRelative(summary.lastAtMs)} />
      </div>
    </div>
  );
}

export function RecentCalls({ events, ownerLabel, loading }: {
  events: UsageEventEntry[];
  ownerLabel?: (id: number | null | undefined) => string;
  loading?: boolean;
}) {
  if (loading) return <div className="section-stack" role="status" aria-label="Loading calls">
    {[0, 1, 2].map((key) => <Skeleton key={key} className="h-8" />)}
  </div>;
  if (!events.length) return <EmptyState title="No usage" body="Calls will appear here when an agent makes a request." icon={<RadioTower />} />;
  return (
    <div className="max-h-[34rem] min-w-0 overflow-auto overscroll-contain rounded-lg" tabIndex={0} role="region" aria-label="Call history">
      <table className="app-table min-w-[41rem]">
        <caption className="sr-only">Recent calls</caption>
        <thead className="sticky top-0 z-10 bg-background">
          <tr>
            <th scope="col">When</th>
            {ownerLabel && <th scope="col">User</th>}
            <th scope="col">Agent</th>
            <th scope="col">Channel</th>
            <th scope="col">Model</th>
            <th className="text-right" scope="col">Tokens</th>
            <th scope="col">Status</th>
          </tr>
        </thead>
        <tbody>
          {events.map((event, index) => (
            <tr key={[event.createdAtMs, event.responseId, index].join("-")}>
              <td className="whitespace-nowrap text-[13px] text-muted-foreground">{formatWhen(event.createdAtMs)}</td>
              {ownerLabel && <td className="min-w-32">{ownerLabel(event.ownerUserId)}</td>}
              <td className="min-w-28 font-mono text-xs">{event.agentId || "—"}</td>
              <td className="min-w-24">{event.channelName || event.channelId || "—"}</td>
              <td className="min-w-28 font-mono text-xs">{event.model || event.requestedModel || "—"}</td>
              <td className="text-right font-mono text-[13px]">{formatInt(event.totalTokens)}</td>
              <td className="min-w-28 max-w-72">
                <Badge tone={event.error || /failed|error/i.test(event.status || "") ? "danger" : "success"}>{event.error || event.status || "ok"}</Badge>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
