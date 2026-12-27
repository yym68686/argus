"use client";
import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { useT } from "@/lib/i18n";
import { useGatewayWsUrlState } from "@/lib/gateway";
import { fetchMySessions } from "@/lib/self";
import { type AdminSessionRow } from "@/lib/admin";
import { useConfirmDialog } from "@/components/confirm-dialog";
import { ConsoleShell } from "@/components/console-shell";
import { InlineError } from "@/components/console-primitives";
import { Button } from "@/components/argus-ui/controls";
import { SessionDirectory } from "@/components/argus-ui/session-directory";
import { useSessionDeletion } from "@/components/argus-ui/use-session-deletion";

export default function MySessions() {
  const t = useT();
  const [wsUrl] = useGatewayWsUrlState();
  const [sessions, setSessions] = useState<AdminSessionRow[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const { confirm, confirmDialog } = useConfirmDialog();
  const { deletingId, handleDelete } = useSessionDeletion({ wsUrl, sessions, setSessions, confirm, loading });
  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const result = await fetchMySessions(wsUrl, signal);
        if (!signal?.aborted) {
          setSessions(result.sessions);
          setError("");
        }
      } catch (err) {
        if (!signal?.aborted) setError((err as Error).message);
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [wsUrl],
  );
  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(() => refresh(controller.signal));
    return () => controller.abort();
  }, [refresh]);
  return (
    <ConsoleShell
      title="My sessions"
      actions={
        <Button
          variant="secondary"
          disabled={loading || !!deletingId}
          onClick={() => {
            setLoading(true);
            void refresh();
          }}
        >
          <RefreshCw />
          {t("Refresh")}
        </Button>
      }
    >
      {confirmDialog}
      {error && <InlineError message={error} />}
      <SessionDirectory
        sessions={sessions ?? []}
        unavailable={!sessions && !loading}
        loading={loading}
        deletingId={deletingId}
        onDelete={handleDelete}
      />
    </ConsoleShell>
  );
}
