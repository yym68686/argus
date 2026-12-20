"use client";

import React from "react";
import { Activity, Cable, ChartColumn, KeyRound, RefreshCw, Save, Send, Settings2, Trash2 } from "lucide-react";
import { toast } from "@/components/argus-ui/notifications";

import { useT, translateNow } from "@/lib/i18n";
import { Disclosure } from "@/components/argus-ui/disclosure";
import { useAuth } from "@/components/admin-gate";
import { useConfirmDialog } from "@/components/confirm-dialog";
import { Badge, EmptyState, Fact, InlineError, ContentSection, Skeleton } from "@/components/console-primitives";
import { ConsoleShell } from "@/components/console-shell";
import { GatewayField } from "@/components/argus-ui/gateway-field";
import { Button, Input } from "@/components/argus-ui/controls";
import {
  type AdminOverviewResponse,
  type GatewayApiAccessSettingsResponse,
  type TelegramBotTokenSettingsResponse,
  fetchAdminOverview,
  fetchGatewayApiAccessSettings,
  fetchTelegramBotTokenSettings,
  updateGatewayApiAccessSettings,
  updateGatewayApiSettings,
  updateTelegramBotTokenSettings,
} from "@/lib/admin";
import { formatInt } from "@/lib/format";
import { gatewayFetchJson, useGatewayWsUrlState } from "@/lib/gateway";
import { cn } from "@/lib/utils";

interface GatewayHealth {
  ok?: boolean;
}

export default function SettingsPage() {
  const { user } = useAuth();

  if (!user?.isAdmin) return null;
  return <AdminSettingsPage />;
}

function AdminSettingsPage() {
  const t = useT();
  const { confirm, confirmDialog } = useConfirmDialog();
  const [wsUrl] = useGatewayWsUrlState();
  const [overview, setOverview] = React.useState<AdminOverviewResponse | null>(null);
  const [gatewayAccess, setGatewayAccess] = React.useState<GatewayApiAccessSettingsResponse | null>(null);
  const [gatewayBaseUrlDraft, setGatewayBaseUrlDraft] = React.useState("");
  const [gatewayApiKeyDraft, setGatewayApiKeyDraft] = React.useState("");
  const [telegramBotToken, setTelegramBotToken] = React.useState<TelegramBotTokenSettingsResponse | null>(null);
  const [telegramTokenDraft, setTelegramTokenDraft] = React.useState("");
  const [health, setHealth] = React.useState<GatewayHealth | null>(null);
  const [ready, setReady] = React.useState<GatewayHealth | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [gatewayAccessBusy, setGatewayAccessBusy] = React.useState(false);
  const [gatewayApiBusy, setGatewayApiBusy] = React.useState(false);
  const [telegramTokenBusy, setTelegramTokenBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const latest = React.useRef(0);

  const refresh = React.useCallback(async (opts?: { notify?: boolean }) => {
    const id = ++latest.current;
    setLoading(true);
    setError(null);
    const [summary, live, readiness, api, telegram] = await Promise.allSettled([
      fetchAdminOverview(wsUrl),
      gatewayFetchJson<GatewayHealth>(wsUrl, "/healthz"),
      gatewayFetchJson<GatewayHealth>(wsUrl, "/readyz"),
      fetchGatewayApiAccessSettings(wsUrl),
      fetchTelegramBotTokenSettings(wsUrl),
    ]);
    if (id !== latest.current) return;
    setOverview(summary.status === "fulfilled" ? summary.value : null);
    setHealth(live.status === "fulfilled" ? live.value : null);
    setReady(readiness.status === "fulfilled" ? readiness.value : null);
    setGatewayAccess(api.status === "fulfilled" ? api.value : null);
    setTelegramBotToken(telegram.status === "fulfilled" ? telegram.value : null);
    if (api.status === "fulfilled") {
      setGatewayBaseUrlDraft(api.value.gatewayOpenaiBaseUrl || "");
      setGatewayApiKeyDraft("");
    }
    const names = ["overview", "health", "readiness", "LLM API", "Telegram"];
    const failures = [summary, live, readiness, api, telegram].flatMap((result, i) =>
      result.status === "rejected" ? [names[i]] : []);
    if (failures.length) setError(translateNow("Couldn’t load {0}. Refresh to retry.", failures.join(", ")));
    else if (opts?.notify) toast.success("Settings refreshed");
    setLoading(false);
  }, [wsUrl]);

  React.useEffect(() => {
    void Promise.resolve().then(() => refresh());
    return () => { latest.current += 1; };
  }, [refresh]);

  const toggleGatewayAccessDefault = React.useCallback(async () => {
    if (!wsUrl.trim()) return;
    if (!gatewayAccess) {
      toast.error("Gateway access state unavailable");
      return;
    }
    const nextEnabled = !gatewayAccess.gatewayOpenaiDefaultEnabled;
    setGatewayAccessBusy(true);
    try {
      const next = await updateGatewayApiAccessSettings(wsUrl, nextEnabled);
      setGatewayAccess(next);
      toast.success(nextEnabled ? "Gateway API default enabled" : "Gateway API default disabled");
    } catch (err) {
      toast.error((err as Error)?.message || String(err));
    } finally {
      setGatewayAccessBusy(false);
    }
  }, [gatewayAccess, wsUrl]);

  const saveGatewayApi = React.useCallback(async () => {
    if (!wsUrl.trim()) return;
    const nextBaseUrl = gatewayBaseUrlDraft.trim();
    const nextApiKey = gatewayApiKeyDraft.trim();
    if (!nextBaseUrl) {
      toast.error("Enter a gateway base URL");
      return;
    }
    setGatewayApiBusy(true);
    try {
      const next = await updateGatewayApiSettings(wsUrl, {
        baseUrl: nextBaseUrl,
        ...(nextApiKey ? { apiKey: nextApiKey } : {}),
      });
      setGatewayAccess(next);
      setGatewayBaseUrlDraft(next.gatewayOpenaiBaseUrl || "");
      setGatewayApiKeyDraft("");
      toast.success("Gateway LLM API saved");
    } catch (err) {
      toast.error((err as Error)?.message || String(err));
    } finally {
      setGatewayApiBusy(false);
    }
  }, [gatewayApiKeyDraft, gatewayBaseUrlDraft, wsUrl]);

  const clearGatewayApiKey = React.useCallback(async () => {
    if (!wsUrl.trim()) return;
    if (!await confirm({ title: "Clear gateway API key override?", confirmLabel: "Clear key" })) return;
    setGatewayApiBusy(true);
    try {
      const next = await updateGatewayApiSettings(wsUrl, { apiKey: null });
      setGatewayAccess(next);
      setGatewayBaseUrlDraft(next.gatewayOpenaiBaseUrl || "");
      setGatewayApiKeyDraft("");
      toast.success("Gateway API key override cleared");
    } catch (err) {
      toast.error((err as Error)?.message || String(err));
    } finally {
      setGatewayApiBusy(false);
    }
  }, [confirm, wsUrl]);

  const clearGatewayBaseUrl = React.useCallback(async () => {
    if (!wsUrl.trim()) return;
    if (!await confirm({ title: "Clear gateway base URL override?", confirmLabel: "Clear URL" })) return;
    setGatewayApiBusy(true);
    try {
      const next = await updateGatewayApiSettings(wsUrl, { baseUrl: null });
      setGatewayAccess(next);
      setGatewayBaseUrlDraft(next.gatewayOpenaiBaseUrl || "");
      toast.success("Gateway base URL override cleared");
    } catch (err) {
      toast.error((err as Error)?.message || String(err));
    } finally {
      setGatewayApiBusy(false);
    }
  }, [confirm, wsUrl]);

  const saveTelegramToken = React.useCallback(async () => {
    if (!wsUrl.trim()) return;
    const nextToken = telegramTokenDraft.trim();
    if (!nextToken) {
      toast.error("Enter a Telegram bot token");
      return;
    }
    setTelegramTokenBusy(true);
    try {
      const next = await updateTelegramBotTokenSettings(wsUrl, nextToken);
      setTelegramBotToken(next);
      setTelegramTokenDraft("");
      toast.success("Telegram bot token saved");
    } catch (err) {
      toast.error((err as Error)?.message || String(err));
    } finally {
      setTelegramTokenBusy(false);
    }
  }, [telegramTokenDraft, wsUrl]);

  const clearTelegramToken = React.useCallback(async () => {
    if (!wsUrl.trim()) return;
    if (!await confirm({ title: "Clear Telegram bot token override?", confirmLabel: "Clear token" })) return;
    setTelegramTokenBusy(true);
    try {
      const next = await updateTelegramBotTokenSettings(wsUrl, null);
      setTelegramBotToken(next);
      setTelegramTokenDraft("");
      toast.success("Telegram bot token override cleared");
    } catch (err) {
      toast.error((err as Error)?.message || String(err));
    } finally {
      setTelegramTokenBusy(false);
    }
  }, [confirm, wsUrl]);

  const apiBusy = loading || gatewayAccessBusy || gatewayApiBusy;
  const telegramBusy = loading || telegramTokenBusy;
  return (
    <ConsoleShell title={t("Settings")}
      actions={<Button variant="secondary" disabled={apiBusy || telegramBusy} onClick={() => void refresh({ notify: true })}>
        <RefreshCw className={cn(loading && "motion-safe:animate-spin")} /> {t("Refresh")}
      </Button>}>
      {confirmDialog}
      {error && <InlineError message={error} />}
      <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
        <div className="grid min-w-0 gap-5">
          <ContentSection title="Gateway LLM API" icon={<Settings2 />} contentClassName="@container grid gap-5"
            action={gatewayAccess && <Badge tone={gatewayAccess.gatewayOpenaiConfigured ? "success" : "default"}>
              {gatewayAccess.gatewayOpenaiConfigured ? t("Configured") : t("Not configured")}
            </Badge>}>
            {!gatewayAccess ? <Unavailable layout="api" loading={loading} /> : <>
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-muted/40 p-4">
                <div className="space-y-1">
                  <p className="text-sm font-medium">{t(gatewayAccess.gatewayOpenaiDefaultEnabled ? "Default access enabled" : "Default access disabled")}</p>
                  <p className="text-xs text-muted-foreground">{t("Exceptions · {0} allowed · {1} denied", formatInt(gatewayAccess.allowOverrideCount), formatInt(gatewayAccess.denyOverrideCount))}</p>
                </div>
                <Button variant="secondary" disabled={apiBusy} onClick={() => void toggleGatewayAccessDefault()}>
                  {gatewayAccessBusy ? t("Saving…") : gatewayAccess.gatewayOpenaiDefaultEnabled ? t("Disable default") : t("Enable default")}
                </Button>
              </div>
              {gatewayAccess.gatewayOpenaiApiKeyError && <InlineError message={gatewayAccess.gatewayOpenaiApiKeyError} />}
              <form className="grid min-w-0 gap-4" onSubmit={(event) => { event.preventDefault(); void saveGatewayApi(); }}>
                <div className="grid min-w-0 gap-4 @xl:grid-cols-2">
                  <label className="field">{t("Base URL")}
                    <Input id="gateway-openai-base-url" type="url" size="lg" required disabled={apiBusy}
                      value={gatewayBaseUrlDraft} onValueChange={setGatewayBaseUrlDraft}
                      placeholder="https://api.openai.com/v1" autoComplete="off" spellCheck={false} />
                  </label>
                  <label className="field">{t("API key")}
                    <Input id="gateway-openai-api-key" type="password" size="lg" value={gatewayApiKeyDraft} disabled={apiBusy}
                      onValueChange={setGatewayApiKeyDraft} autoComplete="new-password" spellCheck={false}
                      placeholder={gatewayAccess.gatewayOpenaiApiKeyMasked || t("Set API key")} />
                  </label>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button type="submit" disabled={apiBusy || !gatewayBaseUrlDraft.trim()}><Save />{gatewayApiBusy ? t("Saving…") : t("Save API")}</Button>
                  <Button variant="ghost" disabled={apiBusy || !gatewayAccess.hasStoredGatewayOpenaiApiKey} onClick={() => void clearGatewayApiKey()}>
                    <KeyRound />{t("Clear key")}
                  </Button>
                  <Button variant="ghost" disabled={apiBusy || !gatewayAccess.hasStoredGatewayOpenaiBaseUrl} onClick={() => void clearGatewayBaseUrl()}>
                    <Trash2 />{t("Clear URL")}
                  </Button>
                </div>
              </form>
              <Disclosure label={t("API endpoints and sources")} className="border-t pt-3">
              <div className="info-grid">
                <Fact label="Base URL source" value={t(gatewayAccess.gatewayOpenaiBaseUrlSource || "—")} />
                <Fact label="Key source" value={t(gatewayAccess.gatewayOpenaiApiKeySource || "—")} />
                <Fact label="Responses URL" value={gatewayAccess.gatewayOpenaiResponsesUrl || "—"} mono />
                <Fact label="Models URL" value={gatewayAccess.gatewayOpenaiModelsUrl || "—"} mono />
              </div>
              </Disclosure>
            </>}
          </ContentSection>
          <ContentSection title="Telegram Bot" icon={<Send />} contentClassName="@container grid gap-5"
            action={telegramBotToken && <Badge tone={telegramBotToken.configured ? "success" : "default"}>
              {telegramBotToken.configured ? t("Configured") : t("Not configured")}
            </Badge>}>
            {!telegramBotToken ? <Unavailable layout="telegram" loading={loading} /> : <>
              {telegramBotToken.error && <InlineError message={telegramBotToken.error} />}
              <form className="flex min-w-0 flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); void saveTelegramToken(); }}>
                <label className="field min-w-[min(14rem,100%)] flex-1">{t("Bot token")}
                  <Input type="password" value={telegramTokenDraft} onValueChange={setTelegramTokenDraft}
                    disabled={telegramBusy} placeholder={t("Enter a new token")} autoComplete="new-password" spellCheck={false} />
                </label>
                <Button type="submit" disabled={telegramBusy || !telegramTokenDraft.trim()}><Save />{telegramTokenBusy ? t("Saving…") : t("Save token")}</Button>
                <Button variant="ghost" disabled={telegramBusy || !telegramBotToken.hasStoredToken} onClick={() => void clearTelegramToken()}><Trash2 />{t("Clear")}</Button>
              </form>
              <Disclosure label={t("Token details")}>
              <div className="grid min-w-0 gap-4 @lg:grid-cols-3">
                <Fact label="Token source" value={t(telegramBotToken.source)} />
                <Fact label="Active token" value={telegramBotToken.tokenMasked || "—"} mono />
                <Fact label="Saved override" value={telegramBotToken.hasStoredToken ? telegramBotToken.storedTokenMasked || t("Stored") : t("None")} mono />
              </div>
              </Disclosure>
            </>}
          </ContentSection>
        </div>

        <div className="grid min-w-0 gap-5">
          <ContentSection title="Service checks" icon={<Activity />} contentClassName="-my-2 divide-y">
            <Check label="Gateway health" ok={health?.ok} loading={loading} />
            <Check label="Readiness" ok={ready?.ok} loading={loading} />
            <Check label="Admin overview" ok={overview?.ok} loading={loading} />
            <Check label="LLM API settings" ok={gatewayAccess?.ok} loading={loading} />
            <Check label="Telegram settings" ok={telegramBotToken?.ok} loading={loading} />
          </ContentSection>
          <ContentSection title="Connection" icon={<Cable />} contentClassName="grid gap-3">
            <GatewayField key={wsUrl} value={wsUrl} />
            <p className="text-xs leading-relaxed text-muted-foreground">{t("Applies to this browser. Switching servers requires a new sign-in.")}</p>
          </ContentSection>
          <ContentSection title="Gateway activity" icon={<ChartColumn />}
            >
            {!overview ? <Unavailable loading={loading} /> : <div className="grid min-w-0 grid-cols-2 gap-4">
              <Fact label="Users" value={formatInt(overview.totals.userCount)} />
              <Fact label="Live sessions" value={formatInt(overview.totals.sessionCount)} />
              <Fact label="Agents" value={formatInt(overview.totals.agentCount)} />
              <Fact label="Channels" value={formatInt(overview.totals.channelCount)} />
              <Fact label="24h requests" value={formatInt(overview.usage24h.requestCount)} />
              <Fact label="24h tokens" value={formatInt(overview.usage24h.totalTokens)} />
            </div>}
          </ContentSection>
        </div>
      </div>
    </ConsoleShell>
  );
}

function Unavailable({ loading, layout }: { loading: boolean; layout?: "api" | "telegram" }) {
  if (!loading) return <EmptyState title="Settings unavailable" />;
  if (!layout) return <div className="grid grid-cols-2 gap-4">
    {[0, 1, 2, 3, 4, 5].map((id) => <div key={id}><Skeleton className="h-4 w-24" /><Skeleton className="mt-1 h-5 w-12" /></div>)}
  </div>;
  return <>
    {layout === "api" && <Skeleton className="h-20 rounded-xl" />}
    <div className="grid gap-4 @xl:grid-cols-2">{(layout === "api" ? [0, 1] : [0]).map((id) =>
      <div key={id}><Skeleton className="h-4 w-16" /><Skeleton className="mt-2 h-11" /></div>)}</div>
    <Skeleton className="h-9 w-36" />
    {layout === "api" && <Skeleton className="h-9 w-48" />}
  </>;
}

function Check({ label, ok, loading }: { label: string; ok?: boolean; loading: boolean }) {
  const t = useT();
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-2.5">
      <div className="min-w-0 flex-1 basis-36">
        <p className="text-sm font-medium">{t(label)}</p>
      </div>
      {loading ? <Skeleton className="h-5 w-16" /> : <Badge tone={ok ? "success" : "danger"}>{ok ? t("Available") : t("Failed")}</Badge>}
    </div>
  );
}
