"use client";

import { useT } from "@/lib/i18n";
import * as React from "react";
import { RefreshCw } from "lucide-react";
import { toast } from "@/components/argus-ui/notifications";

import { useSessionDeletion } from "@/components/argus-ui/use-session-deletion";
import { useConfirmDialog } from "@/components/confirm-dialog";
import { useAuth } from "@/components/admin-gate";
import { InlineError } from "@/components/console-primitives";
import { ConsoleShell } from "@/components/console-shell";
import { Button } from "@/components/argus-ui/controls";
import { type AdminSessionRow, type AdminUserSummary, fetchAdminSessions, fetchAdminUsers } from "@/lib/admin";
import { SessionDirectory } from "@/components/argus-ui/session-directory";
import { useGatewayWsUrlState } from "@/lib/gateway";

function ownerDisplayValue(session: AdminSessionRow, usersById: Map<number, AdminUserSummary>): string {
  const ownerUserId = session.ownerUserId;
  if (typeof ownerUserId !== "number" || !Number.isFinite(ownerUserId) || ownerUserId <= 0) {
    return "—";
  }
  const user = usersById.get(ownerUserId);
  const email = user?.email?.trim();
  const username = user?.username?.trim();
  return email || username || String(ownerUserId);
}

export default function SessionFleetPage() {
  const t = useT();
  const { user } = useAuth();
  const { confirm, confirmDialog } = useConfirmDialog();
  const [wsUrl] = useGatewayWsUrlState();
  const [sessions, setSessions] = React.useState<AdminSessionRow[] | null>(null);
  const [users, setUsers] = React.useState<AdminUserSummary[]>([]);
  const [loading, setLoading] = React.useState(true);
  const { deletingId, handleDelete } = useSessionDeletion({ wsUrl, admin: true, sessions, setSessions, confirm, loading });
  const [error, setError] = React.useState<string | null>(null);

  const refresh = React.useCallback(
    async (opts?: { notify?: boolean }) => {
      if (!wsUrl.trim()) return;
      setLoading(true);
      setError(null);
      try {
        const [sessionsResult, usersResult] = await Promise.allSettled([
          fetchAdminSessions(wsUrl),
          fetchAdminUsers(wsUrl, false),
        ]);
        if (sessionsResult.status === "rejected") {
          throw sessionsResult.reason;
        }
        if (!Array.isArray(sessionsResult.value.sessions)) throw new Error("The gateway returned an unexpected response.");
        setSessions(sessionsResult.value.sessions);
        if (usersResult.status === "fulfilled") {
          setUsers(Array.isArray(usersResult.value.users) ? usersResult.value.users : []);
        } else {
          setUsers([]);
        }
        if (opts?.notify) {
          toast.success("Refreshed");
        }
      } catch (nextError) {
        const message = (nextError as Error)?.message || String(nextError);
        setError(message);
        if (opts?.notify) {
          toast.error(message);
        }
      } finally {
        setLoading(false);
      }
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

  const usersById = React.useMemo(() => {
    const next = new Map<number, AdminUserSummary>();
    for (const item of users) {
      if (typeof item.userId === "number" && Number.isFinite(item.userId) && item.userId > 0) {
        next.set(item.userId, item);
      }
    }
    return next;
  }, [users]);

  if (!user || !user.isAdmin) return null;

  return (
    <ConsoleShell
      title={t("All Sessions")}
      actions={
        <Button type="button" variant="secondary" onClick={() => void refresh({ notify: true })} disabled={loading || !!deletingId}>
          <RefreshCw className="h-4 w-4" />
          {t("Refresh")}
        </Button>
      }
    >
      {confirmDialog}
      {error && <InlineError message={error} />}
      <SessionDirectory sessions={sessions ?? []} unavailable={!sessions && !loading} loading={loading} deletingId={deletingId} onDelete={handleDelete}
        owner={(session) => ownerDisplayValue(session, usersById)}
      />
    </ConsoleShell>
  );
}
