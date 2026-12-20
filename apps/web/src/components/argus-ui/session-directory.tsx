"use client";

import { useRef, useState, type ReactNode } from "react";
import { Activity, Bot, CircleAlert, Server, Trash2, Users } from "lucide-react";
import type { AdminSessionRow } from "@/lib/admin";
import { formatInt } from "@/lib/format";
import { EmptyState, Fact } from "@/components/console-primitives";
import { translateNow, useT } from "@/lib/i18n";
import { Button } from "./controls";
import { FormDialog } from "./form-dialog";
import { DataTable, DirectoryTools, FilterMenu, Summary, type Column } from "./directory";
import { stateInfo, Status } from "./status";

export function sessionDisplayName(session: AdminSessionRow): string {
  return session.name?.trim() || session.sessionId?.trim() || session.containerId?.trim() || translateNow("Unnamed session");
}

function statusOf(session: AdminSessionRow) {
  return stateInfo(session.status).label;
}

interface SessionDirectoryProps {
  sessions: AdminSessionRow[];
  unavailable: boolean;
  loading: boolean;
  deletingId: string | null;
  onDelete: (session: AdminSessionRow, trigger: HTMLElement) => void;
  owner?: (session: AdminSessionRow) => string;
  agent?: (session: AdminSessionRow) => string | null | undefined;
  sharing?: (session: AdminSessionRow) => ReactNode;
}

export function SessionDirectory({ sessions, unavailable, loading, deletingId, onDelete, owner, agent, sharing }: SessionDirectoryProps) {
  const t = useT();
  const trigger = useRef<HTMLButtonElement | null>(null);
  const [selection, setSelected] = useState<AdminSessionRow | null>(null);
  const selected = selection && sessions.find((row) => row.sessionId === selection.sessionId && row.containerId === selection.containerId);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const term = query.trim().toLowerCase();
  const statuses = Array.from(new Set(sessions.map(statusOf))).sort();
  const filter = statuses.includes(status) ? status : "";
  const filtered = sessions.filter((session) => {
    if (filter && filter !== statusOf(session)) return false;
    if (!term) return true;
    return [session.name, session.sessionId, session.provider, session.agentId, session.containerId, t(stateInfo(session.status).label), owner?.(session), agent?.(session)]
      .some((value) => value?.toLowerCase().includes(term));
  });
  const count = (key: "agentId" | "containerId" | "provider" | "ownerUserId") =>
    formatInt(new Set(sessions.map((row) => row[key]).filter(Boolean)).size);

  const columns: Column<AdminSessionRow>[] = [
    { key: "name", label: "Session", value: sessionDisplayName, render: (row) => (
      <button type="button" className="row-title" aria-haspopup="dialog" onClick={(e) => {
        trigger.current = e.currentTarget;
        setSelected(row);
      }}>{sessionDisplayName(row)}</button>
    ) },
    { key: "status", label: "Status", value: (row) => t(stateInfo(row.status).label), render: (row) => <Status value={row.status} /> },
    { key: "agent", label: "Agent", secondary: true, value: (row) => agent?.(row) || row.agentId, render: (row) => agent?.(row) || row.agentId || "—" },
    { key: "provider", label: "Provider", secondary: true, value: (row) => row.provider, render: (row) => row.provider || "—" },
  ];
  if (owner) columns.push({ key: "owner", label: "Owner", secondary: true, value: owner, render: owner });
  columns.push({ key: "actions", label: "Actions", className: "text-right", render: (row) => (
    <div className="row-actions">
      {row.status !== "deleting" && sharing?.(row)}
      <Button variant="ghost" className="text-destructive hover:bg-destructive/10 hover:text-destructive" title={row.status === "delete_failed" ? t("Retry deletion") : t("Delete")} size="sm"
      aria-label={row.status === "delete_failed" ? t("Retry deletion of {0}", sessionDisplayName(row)) : t("Delete {0}", sessionDisplayName(row))} disabled={!row.sessionId?.trim() || row.status === "deleting" || !!deletingId || loading}
      onClick={(event) => onDelete(row, event.currentTarget)}>
      <Trash2 /><span className="hidden @xl:inline">{row.status === "deleting" || deletingId === row.sessionId ? t("Deleting…") : row.status === "delete_failed" ? t("Retry") : t("Delete")}</span>
      </Button>
    </div>
  ) });
  return <>
    <Summary unavailable={unavailable} loading={loading && !sessions.length} items={[
      { label: "Sessions", icon: <Server />, value: formatInt(sessions.length) },
      { label: "Running", icon: <Activity />, value: formatInt(sessions.filter((row) => stateInfo(row.status).label === "Running").length) },
      { label: "Failed", icon: <CircleAlert />, value: formatInt(sessions.filter((row) => stateInfo(row.status).tone === "danger").length) },
      owner ? { label: "Owners", icon: <Users />, value: count("ownerUserId") } : { label: "Agents", icon: <Bot />, value: count("agentId") },
    ]} />
    <section className="panel p-4 sm:p-5" aria-label={t(owner ? "Gateway fleet" : "Your sessions")}>
      <DirectoryTools label="Search sessions" query={query} onQuery={setQuery} clearLabel="Clear session search"
        matched={filtered.length} total={unavailable ? undefined : sessions.length} loading={loading && !sessions.length}>
        <FilterMenu label="Filter by status" value={filter} onChange={setStatus} options={[
          { value: "", label: "All statuses" }, ...statuses.map((value) => ({ value, label: value })),
        ]} />
      </DirectoryTools>
      <DataTable label="Sessions" columns={columns} rows={filtered} rowKey={(row, i) => row.sessionId || row.containerId || i} loading={loading}
        empty={unavailable ? <EmptyState title="Session list unavailable" body="Refresh to retry." /> : <EmptyState title={filter || term ? "No matching sessions" : "No sessions"}
          body={filter || term ? "Try a different name or status." : "Sessions will appear when a runtime connects."} icon={<Server />} />} />
    </section>
    <FormDialog open={!!selected} title={selected ? sessionDisplayName(selected) : t("Session details")}
      finalFocus={() => trigger.current} onOpenChange={(open) => { if (!open) setSelected(null); }}>
      {selected && <div className="section-stack">
        <Status value={selected.status} />
        <div className="info-grid">
          <Fact label="Agent" value={agent?.(selected) || selected.agentId || "—"} />
          {owner && <Fact label="Owner" value={owner(selected)} />}
          <Fact label="Provider" value={selected.provider || "—"} />
          {agent?.(selected) && <Fact label="Agent ID" mono value={selected.agentId || "—"} />}
          <Fact label="Session ID" mono value={selected.sessionId || "—"} />
          <Fact label="Container ID" mono value={selected.containerId || "—"} />
        </div>
      </div>}
    </FormDialog>
  </>;
}
