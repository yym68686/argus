"use client";

import { useRef, useState, type ReactNode } from "react";
import { Activity, Bot, CircleAlert, LoaderCircle, RotateCcw, Server, Trash2, Users } from "lucide-react";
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

  const nameCounts = new Map<string, number>();
  for (const row of sessions) {
    const name = sessionDisplayName(row);
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  const identifier = (row: AdminSessionRow) =>
    (nameCounts.get(sessionDisplayName(row)) ?? 0) > 1 ? row.agentId || row.sessionId : undefined;

  const columns: Column<AdminSessionRow>[] = [
    { key: "name", label: "Session", value: sessionDisplayName, render: (row) => (
      <button type="button" className="row-title" aria-haspopup="dialog" onClick={(e) => {
        trigger.current = e.currentTarget;
        setSelected(row);
      }}>
        <span>{sessionDisplayName(row)}
          {identifier(row) && <span className="block text-xs font-normal text-muted-foreground @2xl:hidden">{identifier(row)}</span>}
        </span>
      </button>
    ) },
    { key: "status", label: "Status", value: (row) => t(stateInfo(row.status).label), render: (row) => <Status value={row.status} /> },
    { key: "agent", label: "Agent", secondary: true, value: (row) => agent?.(row) || row.agentId, render: (row) => agent?.(row) || row.agentId || "—" },
    { key: "provider", label: "Provider", secondary: true, value: (row) => row.provider, render: (row) => row.provider || "—" },
  ];
  if (owner) columns.push({ key: "owner", label: "Owner", secondary: true, value: owner, render: owner });
  columns.push({ key: "actions", label: "Actions", className: "text-right", render: (row) => {
    const deleting = row.status === "deleting" || deletingId === row.sessionId;
    const failed = row.status === "delete_failed";
    const label = identifier(row) || sessionDisplayName(row);
    const progress = typeof row.archivedFileCount === "number"
      ? t(row.archivedFileCount === 1 ? "{0} file archived" : "{0} files archived", formatInt(row.archivedFileCount))
      : t("Deleting…");
    return <div className="row-actions">
      {!deleting && sharing?.(row)}
      <Button variant="ghost" className={deleting ? "text-muted-foreground disabled:opacity-100" : "text-destructive hover:bg-destructive/10 hover:text-destructive"}
        title={deleting ? progress : failed ? t("Retry deletion") : t("Delete")} size="sm"
        aria-label={failed ? t("Retry deletion of {0}", label) : t("Delete {0}", label)}
        aria-busy={deleting || undefined}
        disabled={!row.sessionId?.trim() || deleting || !!deletingId || loading}
        onClick={(event) => onDelete(row, event.currentTarget)}>
        {deleting ? <LoaderCircle className="motion-safe:animate-spin" /> : failed ? <RotateCcw /> : <Trash2 />}
        <span className="hidden tabular-nums @xl:inline">{deleting ? progress : failed ? t("Retry") : t("Delete")}</span>
      </Button>
    </div>;
  } });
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
          {selected.status === "deleting" && typeof selected.archivedFileCount === "number" &&
            <Fact label="Files archived" value={formatInt(selected.archivedFileCount)} />}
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
