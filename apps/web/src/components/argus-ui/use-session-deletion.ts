"use client";

import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { ConfirmOptions } from "@/components/confirm-dialog";
import { deleteAdminSession, fetchAdminSessions, type AdminSessionRow } from "@/lib/admin";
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
  const pending = useRef(new Set<string>());
  const list = admin ? fetchAdminSessions : fetchMySessions;
  const remove = admin ? deleteAdminSession : deleteMySession;

  useEffect(() => {
    if (!sessions) return;
    const byId = new Map(sessions.map((row) => [row.sessionId, row]));
    for (const id of pending.current) {
      const row = byId.get(id);
      if (!row) toast.success("Session deleted");
      else if (row.status === "delete_failed") toast.error(translateNow("Could not delete session {0}. You can retry.", id));
    }
    pending.current = new Set(sessions.flatMap((row) => row.status === "deleting" && row.sessionId ? [row.sessionId] : []));
    if (!pending.current.size || loading || deletingId || !wsUrl) return;

    // Refresh only the session list. Never replay a DELETE on transport failure.
    const controller = new AbortController();
    let delay = 3000;
    const check = async () => {
      try {
        const result = await list(wsUrl, controller.signal);
        if (!Array.isArray(result.sessions)) throw new Error("Invalid session list");
        if (!controller.signal.aborted) setSessions(result.sessions);
      } catch {
        if (controller.signal.aborted) return;
        if (delay === 3000) toast.error("Could not check deletion progress. Retrying…");
        delay = Math.min(delay * 2, 30000);
        timer = window.setTimeout(check, delay);
      }
    };
    let timer = window.setTimeout(check, delay);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [sessions, wsUrl, setSessions, list, loading, deletingId]);

  async function handleDelete(session: AdminSessionRow, trigger?: HTMLElement) {
    const id = session.sessionId?.trim();
    if (!id || !wsUrl.trim() || deletingId || session.status === "deleting") return false;
    const confirmed = await confirm({
      title: "Delete session?",
      body: session.agentId
        ? translateNow("Delete session {0} and its linked agent {1}? This cannot be undone.", id, session.agentId)
        : translateNow("Delete session {0}? This cannot be undone.", id),
      confirmLabel: "Delete session",
      tone: "destructive",
    }, trigger);
    if (!confirmed) return false;

    setDeletingId(id);
    try {
      const result = await remove(wsUrl, id, session.provider === "fugue" ? session.containerId : undefined);
      if (result.ok !== true) throw new Error("The gateway returned an unexpected response.");
      if (result.status === "deleting") {
        setSessions((rows) => rows?.map((row) => row.sessionId === id ? { ...row, status: "deleting" } : row) ?? null);
        toast.info("Session deletion started");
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
