"use client";

import { useRef, useState } from "react";
import { ChevronRight, BarChart3, RadioTower } from "lucide-react";
import { AnimatedValue, InlineError, EmptyState, Fact, Skeleton } from "@/components/console-primitives";
import { AnimatedCircularProgressBar } from "@/components/magicui/animated-circular-progress-bar";
import { StripedPattern } from "@/components/magicui/striped-pattern";
import type { UsageEventEntry, UsageSummary } from "@/lib/admin";
import { useT } from "@/lib/i18n";
import { DataTable, DirectoryTools, FilterMenu, type Column } from "./directory";
import { FormDialog } from "./form-dialog";
import { Status, stateInfo } from "./status";
import { formatInt, formatRelative, formatWhen, formatUsd } from "@/lib/format";

export function TokenUsage({ summary, loading }: { summary?: UsageSummary; loading?: boolean }) {
  const t = useT();
  if (loading) return <div role="status" aria-label={t("Loading usage")} className="@container">
    <div className="grid items-center gap-6 @sm:grid-cols-[auto_minmax(0,1fr)]">
      <div className="flex items-center gap-2 @sm:flex-col"><Skeleton className="size-24 rounded-full" /><Skeleton className="h-4 w-20" /></div>
      <div className="grid gap-3.5">{[0, 1, 2].map((i) => <div className="grid gap-1.5" key={i}>
        <div className="flex h-5 items-center justify-between"><Skeleton className="h-4 w-20" /><Skeleton className="h-4 w-14" /></div>
        <Skeleton className="h-1.5 rounded-full" />
      </div>)}</div>
    </div>
    <div className="mt-5 grid grid-cols-3 gap-2 border-t pt-4">{[0,1,2].map((i) => <div key={i}>
      <Skeleton className="h-4 w-16" /><Skeleton className="mt-2 h-4 w-20" /></div>)}</div>
  </div>;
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
          <div role="img" aria-label={summary.requestCount ? t("{0} successful requests of {1}", formatInt(summary.okCount), formatInt(summary.requestCount)) : t("No requests")}>
            {summary.requestCount > 0 ? (
              <AnimatedCircularProgressBar className="size-24 text-xl tracking-tight [&>span]:after:content-['%']"
                max={summary.requestCount} value={summary.okCount} gaugePrimaryColor="var(--primary)" gaugeSecondaryColor="var(--accent)" />
            ) : <div className="grid size-24 place-items-center rounded-full border-8 border-accent text-xl text-muted-foreground">—</div>}
          </div>
          <p className="text-xs font-medium text-muted-foreground">{t("Success rate")}</p>
        </div>
        <div className="grid min-w-0 gap-3.5">
          {breakdown.map(({ label, value, color }) => (
            <div key={label} className="grid gap-1.5">
              <div className="flex items-center justify-between gap-3 text-[13px]">
                <span>{t(label)}</span>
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

function callState(row: UsageEventEntry) {
  return row.error ? "failed" : row.status || "unknown";
}

export function RecentCalls({ events, ownerLabel, loading }: {
  events: UsageEventEntry[];
  ownerLabel?: (id: number | null | undefined) => string;
  loading?: boolean;
}) {
  const t = useT();
  const [selected, setSelected] = useState<UsageEventEntry | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const term = query.trim().toLowerCase();
  const rows = events.filter((event) => {
    const info = stateInfo(callState(event));
    if (status === "failed" && info.tone !== "danger") return false;
    if (status === "success" && info.tone !== "success") return false;
    return !term || [ownerLabel?.(event.ownerUserId), event.model, event.agentId, event.requestedModel, event.channelName,
      event.error, event.responseId, event.sessionId, event.channelId, t(info.label)].some((text) => text?.toLowerCase().includes(term));
  });
  const columns: Column<UsageEventEntry>[] = [
    { key: "time", label: "When", value: (event) => event.createdAtMs,
      render: (event) => <button type="button" className="row-title gap-1 text-[13px]" aria-haspopup="dialog"
        onClick={(e) => { opener.current = e.currentTarget; setSelected(event); }}>
        {formatWhen(event.createdAtMs)}<ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
      </button> },
  ];
  if (ownerLabel) columns.push({ key: "user", label: "User", secondary: true,
    value: (event) => ownerLabel(event.ownerUserId), render: (event) => ownerLabel(event.ownerUserId) });
  columns.push(
    { key: "agent", label: "Agent", secondary: true, value: (event) => event.agentId, render: (event) => event.agentId || "—" },
    { key: "model", label: "Model", secondary: true, value: (event) => event.model || event.requestedModel, render: (event) => event.model || event.requestedModel || "—" },
    { key: "tokens", label: "Tokens", numeric: true, value: (event) => event.totalTokens, render: (event) => formatInt(event.totalTokens) },
    { key: "cost", label: "Est. cost", secondary: true, numeric: true, value: (event) => event.estimatedCostUsd,
      render: (event) => event.estimatedCostUsd == null ? "—" : formatUsd(event.estimatedCostUsd) },
    { key: "status", label: "Status", value: callState, render: (event) => <Status value={callState(event)} /> },
  );

  if (!loading && !events.length) return <EmptyState title="No usage" body="Calls will appear here when an agent makes a request." icon={<RadioTower />} />;
  return <>
    {ownerLabel && <DirectoryTools label="Search calls" query={query} onQuery={setQuery} total={events.length} matched={rows.length}>
      <FilterMenu label="Filter by status" options={[
        { value: "", label: "All statuses" }, { value: "success", label: "Succeeded" }, { value: "failed", label: "Failed" },
      ]} value={status} onChange={setStatus} />
    </DirectoryTools>}
    <DataTable label="Call history" columns={columns} rows={rows} loading={loading} className="max-h-[34rem]"
      rowKey={(event, i) => [event.responseId, event.createdAtMs, i].join("-")} />
    <FormDialog title={t("Call details")} open={!!selected} onOpenChange={(open) => { if (!open) setSelected(null); }} finalFocus={() => opener.current}>
      {selected && <div className="section-stack">
        <div className="flex items-center gap-3"><Status value={callState(selected)} /><span>{formatWhen(selected.createdAtMs)}</span></div>
        {selected.error && <InlineError message={selected.error} />}
        <div className="info-grid">
          <Fact label="Tokens" value={formatInt(selected.totalTokens)} />
          <Fact label="Est. cost" value={selected.estimatedCostUsd != null ? formatUsd(selected.estimatedCostUsd) : "—"} />
          <Fact label="Input" value={formatInt(selected.inputTokens)} />
          <Fact label="Output" value={formatInt(selected.outputTokens)} />
          <Fact label="Reasoning" value={formatInt(selected.reasoningTokens)} />
          <Fact label="Model" value={selected.model || selected.requestedModel || "—"} />
          {selected.requestedModel && selected.requestedModel !== selected.model && <Fact label="Requested model" value={selected.requestedModel} />}
          <Fact label="Channel" value={selected.channelName || selected.channelId || "—"} />
          {ownerLabel && <Fact label="User" value={ownerLabel(selected.ownerUserId)} />}
          <Fact label="Agent" value={selected.agentId || "—"} />
          <Fact label="Session ID" value={selected.sessionId || "—"} mono />
          {selected.responseId && <Fact label="Response ID" value={selected.responseId} mono />}
        </div>
      </div>}
    </FormDialog>
  </>;
}
