"use client";

import { useT, translateNow } from "@/lib/i18n";
import * as React from "react";
import { RefreshCw, UserPlus, Users, X } from "lucide-react";
import { toast } from "@/components/argus-ui/notifications";

import { useAuth } from "@/components/admin-gate";
import { PopoverClose, Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useConfirmDialog } from "@/components/confirm-dialog";
import { Badge, InlineError } from "@/components/console-primitives";
import { ConsoleShell } from "@/components/console-shell";
import { Button, Input } from "@/components/argus-ui/controls";
import type { AdminAgentEntry, AdminSessionRow } from "@/lib/admin";
import { SessionDirectory, sessionDisplayName } from "@/components/argus-ui/session-directory";
import { useGatewayWsUrlState } from "@/lib/gateway";
import {
  deleteMySession,
  fetchMyAgents,
  fetchMySessions,
  shareMyAgent,
  type SelfAgentsResponse,
  type SelfSharedUser,
  unshareMyAgent,
} from "@/lib/self";

function sharedUserLabel(user?: SelfSharedUser | null, fallbackUserId?: number): string {
  const email = String(user?.email || "").trim();
  if (email) return email;
  const username = String(user?.username || "").trim();
  if (username) return username.startsWith("@") ? username : `@${username}`;
  return typeof fallbackUserId === "number" && Number.isFinite(fallbackUserId) ? `User ${fallbackUserId}` : "User";
}

function agentShareUserIds(agent?: AdminAgentEntry | null): number[] {
  if (!agent || !Array.isArray(agent.allowedUserIds)) return [];
  const seen = new Set<number>();
  for (const rawUserId of agent.allowedUserIds) {
    const userId = Number(rawUserId);
    if (!Number.isFinite(userId) || userId <= 0 || seen.has(userId)) continue;
    seen.add(userId);
  }
  return Array.from(seen).sort((a, b) => a - b);
}

export default function SessionsPage() {
  const t = useT();
  const { user } = useAuth();
  const { confirm, confirmDialog } = useConfirmDialog();
  const [wsUrl] = useGatewayWsUrlState();
  const [sessions, setSessions] = React.useState<AdminSessionRow[] | null>(null);
  const [agentsState, setAgentsState] = React.useState<SelfAgentsResponse | null>(null);
  const [shareDraftByAgentId, setShareDraftByAgentId] = React.useState<Record<string, string>>({});
  const [loading, setLoading] = React.useState(true);
  const [deletingId, setDeletingId] = React.useState<string | null>(null);
  const [sharingAgentId, setSharingAgentId] = React.useState<string | null>(null);
  const [unsharingKey, setUnsharingKey] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const refresh = React.useCallback(
    async (opts?: { notify?: boolean }) => {
      if (!wsUrl.trim()) return;
      setLoading(true);
      setError(null);
      try {
        const [sessionsResult, agentsResult] = await Promise.allSettled([
          fetchMySessions(wsUrl),
          fetchMyAgents(wsUrl, { bootstrap: false }),
        ]);
        if (sessionsResult.status === "rejected") {
          throw sessionsResult.reason;
        }
        setSessions(Array.isArray(sessionsResult.value.sessions) ? sessionsResult.value.sessions : []);
        let shareLoadFailed = false;
        if (agentsResult.status === "fulfilled") {
          setAgentsState(agentsResult.value);
        } else {
          shareLoadFailed = true;
          const shareMessage = (agentsResult.reason as Error)?.message || String(agentsResult.reason);
          setAgentsState(null);
          setError(translateNow("Sharing data unavailable: {0}", shareMessage));
          if (opts?.notify) {
            toast.error(shareMessage);
          }
        }
        if (opts?.notify && !shareLoadFailed) {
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

  const handleDelete = React.useCallback(
    async (session: AdminSessionRow, trigger: HTMLElement) => {
      const sessionId = String(session.sessionId || "").trim();
      if (!sessionId || !wsUrl.trim()) return;
      const label = sessionDisplayName(session);
      const confirmed = await confirm({
        title: "Delete session?",
        body: translateNow("Delete {0}? This removes the runtime session from your account.", label),
        confirmLabel: "Delete session",
        tone: "destructive",
      }, trigger);
      if (!confirmed) return;
      setDeletingId(sessionId);
      setError(null);
      try {
        await deleteMySession(wsUrl, sessionId);
        setSessions((current) => current?.filter((item) => String(item.sessionId || "").trim() !== sessionId) ?? null);
        toast.success("Session deleted");
        await refresh({ notify: false });
      } catch (nextError) {
        const message = (nextError as Error)?.message || String(nextError);
        setError(message);
        toast.error(message);
      } finally {
        setDeletingId(null);
      }
    },
    [confirm, refresh, wsUrl],
  );

  const handleShare = React.useCallback(
    async (agentId: string) => {
      const account = String(shareDraftByAgentId[agentId] || "").trim();
      if (!agentId || !wsUrl.trim()) return;
      if (!account) {
        toast.error("Account is required");
        return;
      }
      setSharingAgentId(agentId);
      setError(null);
      try {
        const result = await shareMyAgent(wsUrl, agentId, { account });
        setAgentsState(result);
        setShareDraftByAgentId((current) => {
          const next = { ...current };
          delete next[agentId];
          return next;
        });
        toast.success(translateNow("Shared with {0}", sharedUserLabel(result.sharedUser)));
      } catch (nextError) {
        const message = (nextError as Error)?.message || String(nextError);
        setError(message);
        toast.error(message);
      } finally {
        setSharingAgentId(null);
      }
    },
    [shareDraftByAgentId, wsUrl],
  );

  const handleUnshare = React.useCallback(
    async (agent: AdminAgentEntry, targetUserId: number) => {
      if (!agent.agentId || !wsUrl.trim()) return;
      const sharedUser = agentsState?.sharedUsersById?.[String(targetUserId)] ?? null;
      const confirmed = await confirm({
        title: "Remove share?",
        body: translateNow("Stop sharing {0} with {1}?", agent.shortName || agent.agentId, sharedUserLabel(sharedUser, targetUserId)),
        confirmLabel: "Remove share",
        tone: "destructive",
      });
      if (!confirmed) return;
      const key = `${agent.agentId}:${targetUserId}`;
      setUnsharingKey(key);
      setError(null);
      try {
        const result = await unshareMyAgent(wsUrl, agent.agentId, targetUserId);
        setAgentsState(result);
        toast.success("Share removed");
      } catch (nextError) {
        const message = (nextError as Error)?.message || String(nextError);
        setError(message);
        toast.error(message);
      } finally {
        setUnsharingKey(null);
      }
    },
    [agentsState?.sharedUsersById, confirm, wsUrl],
  );

  const agentsById = React.useMemo(() => {
    const next = new Map<string, AdminAgentEntry>();
    for (const agent of agentsState?.agents ?? []) {
      if (agent.agentId) next.set(agent.agentId, agent);
    }
    return next;
  }, [agentsState?.agents]);

  const sharedUsersById = agentsState?.sharedUsersById ?? {};

  if (!user) return null;

  return (
    <ConsoleShell
      title={t("Sessions")}
      actions={
        <Button type="button" variant="secondary" onClick={() => void refresh({ notify: true })} disabled={loading}>
          <RefreshCw className="h-4 w-4" />
          {t("Refresh")}
        </Button>
      }
    >
      {confirmDialog}
      {error && <InlineError message={error} />}
      <SessionDirectory sessions={sessions ?? []} unavailable={!sessions && !loading} loading={loading} deletingId={deletingId} onDelete={handleDelete}
        agent={(session) => agentsById.get(session.agentId || "")?.shortName}
        sharing={(session) => {
          const agent = agentsById.get(session.agentId || "");
          if (!agent) return null;
          if (!agent.isOwner) return <Badge tone="default"><span className="hidden @md:inline">{t("Shared with you")}</span><span className="@md:hidden">{t("Shared")}</span></Badge>;
          const label = sessionDisplayName(session);
          const shareUserIds = agentShareUserIds(agent);
          return (
            <Popover>
              <div className="flex items-center gap-2">
                <PopoverTrigger className="text-action min-h-9 min-w-9 justify-center [&_svg]:size-4" title={t("Share")} aria-label={t("Manage sharing for {0}", label)}>
                  <Users aria-hidden="true" /><span className="hidden @xs:inline">{t("Sharing")}</span>
                </PopoverTrigger>
                <span className="hidden whitespace-nowrap text-xs text-muted-foreground @md:inline">{t("{0} shared", shareUserIds.length)}</span>
              </div>
              <PopoverContent side="bottom" align="start" aria-label={t("Manage sharing")} collisionPadding={12} className="grid max-h-(--radix-popover-content-available-height) w-[min(21rem,calc(100vw-2rem))] gap-4 overflow-auto rounded-xl p-5">
                <div className="flex items-center justify-between gap-3">
                  <h3 className="font-semibold">{t("Manage sharing")}</h3>
                  <PopoverClose className="action-icon" aria-label={t("Close")}><X /></PopoverClose>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                {shareUserIds.length ? (
                  shareUserIds.map((targetUserId) => {
                    const sharedUser = sharedUsersById[String(targetUserId)] ?? null;
                    const key = `${agent.agentId}:${targetUserId}`;
                    const removing = unsharingKey === key;
                    return (
                      <span
                        key={targetUserId}
                        className="flex w-full items-center justify-between gap-2 text-xs text-foreground"
                      >
                        <span className="min-w-0 wrap-anywhere">{sharedUserLabel(sharedUser, targetUserId)}</span>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="w-8 px-0!"
                          disabled={removing || loading || sharingAgentId === agent.agentId}
                          onClick={() => void handleUnshare(agent, targetUserId)}
                          aria-label={t("Remove {0}", sharedUserLabel(sharedUser, targetUserId))}
                        >
                          <X className="h-3.5 w-3.5" />
                        </Button>
                      </span>
                    );
                  })
                ) : (
                  <span className="text-xs text-muted-foreground">{t("No shares")}</span>
                )}
              </div>
              <form className="grid gap-2" onSubmit={(event) => {
                event.preventDefault();
                if (!loading && sharingAgentId === null) void handleShare(agent.agentId);
              }}>
                <Input
                  aria-label={t("Account to share with")}
                  value={shareDraftByAgentId[agent.agentId] ?? ""}
                  onValueChange={(value) =>
                    setShareDraftByAgentId((current) => ({
                      ...current,
                      [agent.agentId]: value,
                    }))
                  }
                  placeholder={t("email or username")}
                />
                <Button
                  type="submit"
                  variant="secondary"
                  disabled={loading || sharingAgentId !== null || !String(shareDraftByAgentId[agent.agentId] || "").trim()}
                >
                  <UserPlus className="h-4 w-4" />
                  {t("Share")}
                </Button>
              </form>
              </PopoverContent>
            </Popover>
          );
        }}
      />
    </ConsoleShell>
  );
}
