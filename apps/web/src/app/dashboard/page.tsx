"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { ArrowUpRight, ChartNoAxesCombined, Copy, KeyRound, Send, Server, SquareTerminal } from "lucide-react";
import { useT } from "@/lib/i18n";
import { gatewayFetchJson, useGatewayWsUrlState } from "@/lib/gateway";
import { formatCompact, formatInt, formatWhen } from "@/lib/format";
import type { UsageSummary } from "@/lib/admin";
import { fetchMySessions, type SelfSessionsResponse } from "@/lib/self";
import { useAuth } from "@/components/admin-gate";
import { useConfirmDialog } from "@/components/confirm-dialog";
import { ConsoleShell } from "@/components/console-shell";
import { ContentSection, InlineError, Stat, MetricsSection } from "@/components/console-primitives";
import { TokenUsage } from "@/components/argus-ui/activity";
import { Button } from "@/components/argus-ui/controls";
import { Status } from "@/components/argus-ui/status";
import { copyText } from "@/components/argus-ui/clipboard";
import { toast } from "@/components/argus-ui/notifications";
import { canConnectSession } from "../workbench/workbench-view";

type Connection = { linked: boolean; telegramUserId?: number; sessionId?: string };
type Invitation = { command: string; username?: string; expiresAtMs: number };

export default function Dashboard() {
  const [url] = useGatewayWsUrlState();
  const { user } = useAuth();
  const { confirm, confirmDialog } = useConfirmDialog();
  const t = useT();
  const [sessions, setSessions] = useState<SelfSessionsResponse["sessions"]>();
  const [usage, setUsage] = useState<UsageSummary>();
  const [telegram, setTelegram] = useState<Connection>();
  const [invite, setInvite] = useState<Invitation>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const readLink = () =>
      gatewayFetchJson<Connection>(url, "/me/telegram-link", { signal }).then((link) => {
        if (!signal.aborted) {
          setTelegram(link);
          if (link.linked) setInvite(undefined);
        }
      });
    const onFocus = () => void readLink().catch(() => {});
    window.addEventListener("focus", onFocus);
    void Promise.allSettled([
      readLink(),
      fetchMySessions(url, signal).then((data) => {
        if (!signal.aborted) setSessions(data.sessions);
      }),
      gatewayFetchJson<{ summary: UsageSummary }>(url, "/me/usage", { signal }).then((data) => {
        if (!signal.aborted) setUsage(data.summary);
      }),
    ]).then((all) => {
      if (signal.aborted) return;
      setLoading(false);
      for (const r of all) if (r.status === "rejected") setError(r.reason.message);
    });
    return () => {
      controller.abort();
      window.removeEventListener("focus", onFocus);
    };
  }, [url]);

  async function toggleLink() {
    if (
      telegram?.linked &&
      !(await confirm({ title: "Unlink Telegram?", confirmLabel: "Unlink", tone: "destructive" }))
    )
      return;
    setBusy(true);
    try {
      if (telegram?.linked) {
        await gatewayFetchJson(url, "/me/telegram-link", { method: "DELETE" });
        setTelegram({ linked: false });
        setInvite(undefined);
      } else setInvite(await gatewayFetchJson<Invitation>(url, "/me/telegram-link", { method: "POST" }));
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <ConsoleShell
      title="Dashboard"
      subtitle={user?.email || user?.username || undefined}
      actions={
        <Link
          href="/workbench"
          className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground"
        >
          <SquareTerminal size={18} />
          {t("Workbench")}
          <ArrowUpRight size={16} />
        </Link>
      }
    >
      {confirmDialog}
      {error && <InlineError message={error} />}
      <MetricsSection title="Overview">
        <Stat
          label="My sessions"
          icon={<Server />}
          tone="primary"
          loading={loading}
          value={sessions ? formatInt(sessions.length) : "—"}
        />
        <Stat label="API keys" icon={<KeyRound />} value={formatInt(user?.developerApiKeyCount ?? 0)} />
        <Stat label="24h requests" loading={loading} value={usage ? formatInt(usage.requestCount) : "—"} />
        <Stat label="24h tokens" loading={loading} value={usage ? formatCompact(usage.totalTokens) : "—"} />
      </MetricsSection>
      <div className="grid min-w-0 gap-5 @3xl:grid-cols-[1.1fr_1fr]">
        <ContentSection
          title="My sessions"
          icon={<Server />}
          action={
            <Link href="/my-sessions" className="text-sm text-highlight">
              {t("View all")}
            </Link>
          }
        >
          <div className="divide-y">
            {sessions?.slice(0, 6).map((row) => {
              const label = <span className="truncate">{row.name || row.sessionId}</span>;
              return (
                <div key={row.sessionId} className="flex min-w-0 items-center justify-between gap-3 py-3 text-sm">
                  {canConnectSession(row) ? (
                    <Link
                      className="flex min-w-0 items-center gap-2 hover:text-highlight"
                      href={"/workbench?session=" + encodeURIComponent(row.sessionId!)}
                    >
                      {label}
                      <ArrowUpRight className="size-4 shrink-0" />
                    </Link>
                  ) : (
                    label
                  )}
                  <Status value={row.status} />
                </div>
              );
            })}
            {sessions?.length === 0 && (
              <p className="text-sm text-muted-foreground">{t("Create a session in the workbench to get started.")}</p>
            )}
          </div>
        </ContentSection>
        <div className="grid min-w-0 content-start gap-5">
          <ContentSection title="Telegram" icon={<Send />}>
            <div className="grid min-w-0 gap-3 text-sm">
              <p className="text-muted-foreground">
                {telegram?.linked
                  ? t("Linked to Telegram ID {0}", String(telegram.telegramUserId))
                  : t("Send the one-time command privately to your Argus bot. Never share it.")}
              </p>
              {telegram?.sessionId && <code>{telegram.sessionId}</code>}
              {invite && (
                <div className="grid gap-2 rounded-lg border bg-canvas p-3">
                  <code className="break-all">{invite.command}</code>
                  <span className="text-xs text-muted-foreground">
                    {t("Expires {0}", formatWhen(invite.expiresAtMs))}
                  </span>
                  {invite.username && /^[a-z0-9_]+$/i.test(invite.username) && (
                    <a
                      className="text-highlight underline"
                      href={`https://t.me/${invite.username}?start=${encodeURIComponent(invite.command.slice(7))}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {t("Open @{0} in Telegram", invite.username)}
                    </a>
                  )}
                  <Button variant="secondary" onClick={() => void copyText(invite.command)}>
                    <Copy />
                    {t("Copy command")}
                  </Button>
                </div>
              )}
              <Button
                variant="secondary"
                className="w-fit"
                onClick={() => void toggleLink()}
                disabled={busy || !telegram}
              >
                {t(telegram?.linked ? "Unlink" : invite ? "Generate new command" : "Link Telegram")}
              </Button>
            </div>
          </ContentSection>
          <ContentSection title="Last 24 hours" icon={<ChartNoAxesCombined />}>
            <TokenUsage summary={usage} loading={loading} />
          </ContentSection>
        </div>
      </div>
    </ConsoleShell>
  );
}
