"use client";

import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { ConfirmOptions } from "@/components/confirm-dialog";
import { deleteAdminSession, fetchAdminSessions, fetchSessionDeletions, type AdminSessionRow } from "@/lib/admin";
import { deleteMySession, fetchMySessions } from "@/lib/self";
import { translateNow } from "@/lib/i18n";
import { toast } from "./notifications";

interface SessionDeletionOptions {
  wsUrl: string;
  admin?: boolean;
  sessions: AdminSessionRow[] | null;
  setSessions: Dispatch<SetStateAction<AdminSessionRow[] | null>>;
  confirm: (options: ConfirmOptions, trigger?: HTMLElement) => Promise<boolean>;
  loading: boolean;
}

export function useSessionDeletion({ wsUrl, admin = false, sessions, setSessions, confirm, loading }: SessionDeletionOptions) {
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const pending = useRef(new Map<string, string | undefined>());
  const list = admin ? fetchAdminSessions : fetchMySessions;
  const remove = admin ? deleteAdminSession : deleteMySession;

  useEffect(() => {
    if (!sessions) return;
    const byId = new Map(sessions.map((row) => [row.sessionId, row]));
    for (const [id, container] of pending.current) {
      const row = byId.get(id);
      if (!row) toast.success("Session deleted");
      else if (row.containerId === container && row.status === "delete_failed") toast.error(translateNow("Could not delete session {0}. You can retry.", id));
    }
    pending.current = new Map(sessions.flatMap((row) => row.status === "deleting" && row.sessionId ? [[row.sessionId, row.containerId] as const] : []));
    if (!pending.current.size || loading || deletingId || !wsUrl) return;

    // Keep unrelated rows intact. Never replay a DELETE on transport failure.
    const controller = new AbortController();
    const checking = pending.current;
    let delay = 500;
    let retrying = false;
    const check = async () => {
      try {
        const result = await fetchSessionDeletions(wsUrl, admin, controller.signal);
        if (!Array.isArray(result.sessions)) throw new Error("Invalid session list");
        if (controller.signal.aborted) return;
        const updates = new Map(result.sessions.map((row) => [row.sessionId, row]));
        // Deleting rows have no progress counter. Only re-render on a state change.
        if ([...checking].every(([id, container]) => {
          const row = updates.get(id);
          return row && row.containerId === container && row.status === "deleting";
        })) {
          retrying = false;
          delay = Math.min(delay * 2, 3000);
          timer = window.setTimeout(check, delay);
          return;
        }
        setSessions((rows) => rows?.flatMap((row) => {
          const id = row.sessionId;
          if (!id || row.status !== "deleting" || !checking.has(id) || checking.get(id) !== row.containerId) return [row];
          const update = updates.get(id);
          if (!update) return [];
          if (update.containerId !== row.containerId) return [row];
          return [{ ...row, ...update }];
        }) ?? null);
      } catch {
        if (controller.signal.aborted) return;
        if (!retrying) toast.error("Could not check deletion progress. Retrying…");
        retrying = true;
        delay = Math.min(Math.max(3000, delay * 2), 30000);
        timer = window.setTimeout(check, delay);
      }
    };
    let timer = window.setTimeout(check, delay);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [sessions, wsUrl, setSessions, admin, loading, deletingId]);

  async function handleDelete(session: AdminSessionRow, trigger?: HTMLElement) {
    const id = session.sessionId?.trim();
    if (!id || !wsUrl.trim() || deletingId || session.status === "deleting") return false;
    const confirmed = await confirm({
      title: "Delete session?",
      body: translateNow("Delete session {0} and its container? Argus will not save a copy of the workspace. This cannot be undone.", id),
      confirmLabel: "Delete session",
      tone: "destructive",
    }, trigger);
    if (!confirmed) return false;

    setDeletingId(id);
    try {
      const result = await remove(wsUrl, id, session.containerId);
      if (result.ok !== true) throw new Error("The gateway returned an unexpected response.");
      if (result.status === "deleting") {
        setSessions((rows) => rows?.map((row) => row.sessionId === id && row.containerId === session.containerId
          ? { ...row, status: "deleting" } : row) ?? null);
      } else {
        setSessions((rows) => rows?.filter((row) => row.sessionId !== id) ?? null);
        toast.success("Session deleted");
      }
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof TypeError || /504|gateway time[- ]?out/i.test(message)) {
        toast.error("Deletion could not be confirmed. Check the session status before retrying.");
        try {
          const result = await list(wsUrl);
          if (Array.isArray(result.sessions)) setSessions(result.sessions);
        } catch {
          // Preserve the last known state when both requests fail.
        }
      } else {
        toast.error(message);
      }
      return false;
    } finally {
      setDeletingId(null);
    }
  }

  return { deletingId, handleDelete };
}
