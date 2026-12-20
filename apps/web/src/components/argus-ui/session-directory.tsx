"use client";

import { useState, type ReactNode } from "react";
import { Activity, Bot, Box, Boxes, Filter, Search, Server, Trash2, Users } from "lucide-react";
import type { AdminSessionRow } from "@/lib/admin";
import { formatInt } from "@/lib/format";
import { Badge, ContentSection, EmptyState, MetricsSection, Skeleton, Stat } from "@/components/console-primitives";
import { Button, Input } from "./controls";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

export function sessionDisplayName(session: AdminSessionRow): string {
  return session.name?.trim() || session.sessionId?.trim() || session.containerId?.trim() || "Unnamed session";
}

function statusOf(session: AdminSessionRow) {
  return session.status?.trim().toLowerCase() || "unknown";
}

function statusTone(status: string) {
  if (["running", "ready", "connected", "online"].includes(status)) return "success";
  if (["pending", "starting", "creating", "restarting"].includes(status)) return "warning";
  if (["failed", "error"].includes(status)) return "danger";
  return "default";
}

interface SessionDirectoryProps {
  sessions: AdminSessionRow[];
  loading: boolean;
  deletingId: string | null;
  onDelete: (session: AdminSessionRow, trigger: HTMLElement) => void;
  owner?: (session: AdminSessionRow) => string;
  agent?: (session: AdminSessionRow) => string | null | undefined;
  sharing?: (session: AdminSessionRow) => ReactNode;
}

export function SessionDirectory({ sessions, loading, deletingId, onDelete, owner, agent, sharing }: SessionDirectoryProps) {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const term = query.trim().toLowerCase();
  const statuses = Array.from(new Set(sessions.map(statusOf))).sort();
  const filter = statuses.includes(status) ? status : "";
  const filtered = sessions.filter((session) => {
    if (filter && filter !== statusOf(session)) return false;
    if (!term) return true;
    return [session.name, session.sessionId, session.provider, session.agentId, session.containerId, owner?.(session), agent?.(session)]
      .some((value) => value?.toLowerCase().includes(term));
  });
  const count = (key: "agentId" | "containerId" | "provider" | "ownerUserId") =>
    formatInt(new Set(sessions.map((row) => row[key]).filter(Boolean)).size);
  const containers = count("containerId");

  return <>
    <MetricsSection title={owner ? "Fleet overview" : "Session overview"}>
      <Stat label="Sessions" icon={<Server />} value={formatInt(sessions.length)} />
      <Stat label="Running" icon={<Activity />} value={formatInt(sessions.filter((row) => statusOf(row) === "running").length)} tone="primary" />
      {owner ? <Stat label="Containers" icon={<Box />} value={containers} /> : <Stat label="Agents" icon={<Bot />} value={count("agentId")} />}
      {owner ? <Stat label="Owners" icon={<Users />} value={count("ownerUserId")} /> : <Stat label="Providers" icon={<Boxes />} value={count("provider")} />}
    </MetricsSection>
    <ContentSection title={owner ? "Gateway fleet" : "Your sessions"}
      subtitle={`${formatInt(filtered.length)} of ${formatInt(sessions.length)} sessions · ${containers} containers`}
      action={<div className="flex w-full min-w-0 flex-wrap gap-2">
        <Input type="search" className="min-w-32 flex-1 @xl:min-w-60" aria-label="Search sessions" start={<Search />} placeholder="Search sessions"
          value={query} onValueChange={setQuery} clearLabel="Clear session search" />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="secondary" aria-label={`Filter by status · ${filter || "All statuses"}`}><Filter />{filter || "All statuses"}</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="app-menu">
            <DropdownMenuRadioGroup value={filter} onValueChange={setStatus}>
              <DropdownMenuRadioItem value="">All statuses</DropdownMenuRadioItem>
              {statuses.map((value) => <DropdownMenuRadioItem value={value} key={value}>{value}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>}>
      {loading && !sessions.length ? <div role="status" className="section-stack" aria-label="Loading sessions">
        {[0, 1, 2].map((id) => <Skeleton key={id} className="h-16" />)}
      </div> : filtered.length ? (
        <ul className="record-stack">
          {filtered.map((session, index) => {
            const status = statusOf(session);
            const label = sessionDisplayName(session);
            const id = session.sessionId?.trim();
            const agentName = agent?.(session);
            return <li key={id || session.containerId || index} className="grid min-w-0 items-center gap-4 py-5 @4xl:grid-cols-[1.5fr_1fr_1fr_auto]">
              <div className="flex min-w-0 items-start gap-3">
                <span className="icon-box hidden @sm:inline-grid"><Server /></span>
                <div className="grid min-w-0 gap-1.5">
                  <p className="font-semibold">{label}</p>
                  {id && label !== id && <p className="font-mono text-xs text-muted-foreground">{id}</p>}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge tone={statusTone(status)}>{status}</Badge>
                    {session.provider && <Badge tone="default">{session.provider}</Badge>}
                  </div>
                </div>
              </div>
              <div className="grid min-w-0 gap-1">
                <p className="text-xs text-muted-foreground">Agent</p>
                {agentName && <p>{agentName}</p>}
                <p className="font-mono text-xs">{session.agentId || "—"}</p>
              </div>
              <div className="grid min-w-0 gap-1">
                <p className="text-xs text-muted-foreground">Container</p>
                <p className="font-mono text-xs">{session.containerId || "—"}</p>
                {owner && <p className="mt-1 text-xs"><span className="text-muted-foreground">Owner · </span>{owner(session)}</p>}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3 @4xl:justify-end">
                {sharing?.(session)}
                <Button variant="destructive" size="sm" aria-label={`Delete ${label}`} disabled={!id || !!deletingId || loading}
                  onClick={(event) => onDelete(session, event.currentTarget)}>
                  <Trash2 />{deletingId === id ? "Deleting…" : "Delete"}
                </Button>
              </div>
            </li>;
          })}
        </ul>
      ) : <EmptyState title={filter || term ? "No matching sessions" : "No sessions"}
        body={filter || term ? "Try a different name or status." : "Sessions will appear when a runtime connects."} icon={<Server />} />}
    </ContentSection>
  </>;
}
