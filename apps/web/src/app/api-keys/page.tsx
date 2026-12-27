"use client";

import * as React from "react";
import { Cable, Check, Copy, KeyRound, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { copyText } from "@/components/argus-ui/clipboard";
import { toast } from "@/components/argus-ui/notifications";

import { BorderBeam } from "@/components/magicui/border-beam";
import { FormDialog } from "@/components/argus-ui/form-dialog";
import { useT, translateNow } from "@/lib/i18n";
import { DataTable, DirectoryTools, FilterMenu } from "@/components/argus-ui/directory";
import { Status } from "@/components/argus-ui/status";
import { RecordMenu } from "@/components/argus-ui/record-menu";
import { useConfirmDialog } from "@/components/confirm-dialog";
import { useAuth } from "@/components/admin-gate";
import { Badge, EmptyState, Fact, InlineError, ContentSection } from "@/components/console-primitives";
import { ConsoleShell } from "@/components/console-shell";
import { Button, Input } from "@/components/argus-ui/controls";
import type { AdminChannelEntry } from "@/lib/admin";
import { formatWhen } from "@/lib/format";
import { useGatewayWsUrlState } from "@/lib/gateway";
import {
  createMyDeveloperKey,
  clearMyChannelKey,
  createMyChannel,
  deleteMyChannel,
  fetchMyDeveloperKeys,
  fetchMyChannels,
  renameMyChannel,
  revokeMyDeveloperKey,
  selectMyChannel,
  setMyChannelKey,
  type DeveloperKeyEntry,
  type SelfDeveloperKeysResponse,
  type SelfChannelsResponse,
} from "@/lib/self";
import { connectZeroZero, finishZeroZero } from "./zerozero";
import { cn } from "@/lib/utils";

function channelKind(channel: AdminChannelEntry): string {
  return channel.builtinKind || channel.kind || (channel.isBuiltin ? "builtin" : "custom");
}

function providerStatus(channel: AdminChannelEntry): { label: string; tone: "success" | "warning" | "default" } {
  if (channel.ready) return { label: "Ready", tone: "success" };
  if (channel.disabledByAdmin) return { label: "Disabled", tone: "default" };
  if (channel.channelId === "0-0.pro") return { label: "Sign in required", tone: "warning" };
  if (!channel.hasApiKey && channel.canSetKey) return { label: "Needs key", tone: "warning" };
  return { label: "Pending", tone: "warning" };
}

function isVisibleUserProvider(channel: AdminChannelEntry): boolean {
  return channel.enabledForUser !== false && channel.disabledByAdmin !== true;
}

function visibleChannelsState(nextState: SelfChannelsResponse): SelfChannelsResponse {
  const channels = nextState.channels.filter(isVisibleUserProvider);
  const currentChannel =
    channels.find((channel) => channel.channelId === nextState.currentChannelId) ??
    (nextState.currentChannel && isVisibleUserProvider(nextState.currentChannel) ? nextState.currentChannel : null);
  return {
    ...nextState,
    channels,
    currentChannelId: currentChannel?.channelId ?? null,
    currentChannel,
  };
}

function keyState(key: DeveloperKeyEntry) {
  if (key.revokedAtMs) return "revoked";
  if (key.expiresAtMs && key.expiresAtMs <= Date.now()) return "expired";
  return key.active === false ? "inactive" : "active";
}

export default function ApiKeysPage() {
  const t = useT();
  const [keyQuery, setKeyQuery] = React.useState("");
  const [keyFilter, setKeyFilter] = React.useState("");
  const [providerQuery, setProviderQuery] = React.useState("");
  const [keyDetail, setKeyDetail] = React.useState<DeveloperKeyEntry | null>(null);
  const keyTrigger = React.useRef<HTMLButtonElement | null>(null);
  const [creatingKey, setCreatingKey] = React.useState(false);
  const createKeyTrigger = React.useRef<HTMLButtonElement>(null);
  const { user } = useAuth();
  const { confirm, confirmDialog } = useConfirmDialog();
  const [wsUrl] = useGatewayWsUrlState();
  const [channelsState, setChannelsState] = React.useState<SelfChannelsResponse | null>(null);
  const [developerKeysState, setDeveloperKeysState] = React.useState<SelfDeveloperKeysResponse | null>(null);
  const [selectedChannelId, setSelectedChannelId] = React.useState("");
  const selectedChannelIdRef = React.useRef("");
  const detailTrigger = React.useRef<HTMLButtonElement | null>(null);
  const addProviderTrigger = React.useRef<HTMLButtonElement>(null);
  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [developerKeyName, setDeveloperKeyName] = React.useState("default");
  const [revealedKey, setRevealedKey] = React.useState<(DeveloperKeyEntry & { token: string }) | null>(null);

  const [nameDraft, setNameDraft] = React.useState("");
  const [keyDraft, setKeyDraft] = React.useState("");
  const [addingChannel, setAddingChannel] = React.useState(false);
  const [newName, setNewName] = React.useState("");
  const [newBaseUrl, setNewBaseUrl] = React.useState("");
  const [newApiKey, setNewApiKey] = React.useState("");

  const channels = React.useMemo(() => channelsState?.channels ?? [], [channelsState?.channels]);
  const developerKeys = React.useMemo(() => developerKeysState?.keys ?? [], [developerKeysState?.keys]);
  const zeroZero = channels.find((channel) => channel.channelId === "0-0.pro");
  const [wrongAccount, setWrongAccount] = React.useState(false);
  const [connectionNotice, setConnectionNotice] = React.useState("");
  const readyCount = channels.filter((channel) => channel.ready).length;
  const keyedCount = channels.filter((channel) => channel.hasApiKey).length;

  const selectedChannel = channels.find((channel) => channel.channelId === selectedChannelId);

  const closeChannel = React.useCallback(() => {
    selectedChannelIdRef.current = "";
    setSelectedChannelId("");
    setNameDraft("");
    setKeyDraft("");
  }, [setNameDraft, setKeyDraft]);

  const applyChannels = React.useCallback((nextState: SelfChannelsResponse, updatedChannelId?: string) => {
    const visibleState = visibleChannelsState(nextState);
    setChannelsState(visibleState);
    if (!selectedChannelIdRef.current) return;
    const channel = visibleState.channels.find((item) => item.channelId === selectedChannelIdRef.current);
    if (!channel) {
      closeChannel();
    } else if (channel.channelId === updatedChannelId) {
      setNameDraft(channel.name);
      setKeyDraft("");
    }
  }, [closeChannel, setNameDraft, setKeyDraft]);

  function openChannel(channel: AdminChannelEntry, trigger: HTMLButtonElement | null) {
    detailTrigger.current = trigger;
    selectedChannelIdRef.current = channel.channelId;
    setSelectedChannelId(channel.channelId);
    setNameDraft(channel.name);
    setKeyDraft("");
    setError(null);
  }

  const resetNewChannelDraft = React.useCallback(() => {
    setNewName("");
    setNewBaseUrl("");
    setNewApiKey("");
  }, []);

  const refresh = React.useCallback(
    async (opts?: { notify?: boolean }) => {
      if (!wsUrl.trim()) return;
      setLoading(true);
      setError(null);
      try {
        const [providers, keys] = await Promise.allSettled([
          fetchMyChannels(wsUrl),
          fetchMyDeveloperKeys(wsUrl),
        ]);
        if (providers.status === "fulfilled") applyChannels(providers.value);
        if (keys.status === "fulfilled") setDeveloperKeysState(keys.value);
        if (providers.status === "rejected") throw providers.reason;
        if (keys.status === "rejected") throw keys.reason;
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
    [applyChannels, wsUrl]
  );

  React.useEffect(() => {
    if (!wsUrl.trim() || !user) return;
    let active = true;
    const run = async () => {
      await Promise.resolve();
      if (!active) return;
      const expected = new URLSearchParams(window.location.hash.slice(1)).get("telegramAccount");
      const mismatch = expected !== null && expected !== String(user.userId);
      setWrongAccount(mismatch);
      if (mismatch) return;
      try {
        const result = await finishZeroZero(wsUrl);
        if (result && active) {
          setConnectionNotice(result === "connected" ? "0-0 is now your default provider. You can return to Telegram and refresh." : "Authorization cancelled. Your settings are unchanged.");
        }
      } catch {
        if (active) setConnectionNotice("Could not confirm the 0-0 connection. Check the default provider below before trying again.");
      }
      if (active) await refresh({ notify: false });
    };
    void run();
    return () => { active = false; };
  }, [refresh, wsUrl, user]);

  async function signIn() {
    if (wrongAccount || saving || loading) return;
    setSaving(true);
    setError(null);
    setConnectionNotice("");
    try {
      await connectZeroZero(wsUrl);
    } catch {
      setError(translateNow("0-0 authorization is temporarily unavailable. Try again later. Your settings are unchanged."));
    } finally {
      setSaving(false);
    }
  }

  const createDeveloperKey = React.useCallback(async () => {
    if (!wsUrl.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const result = await createMyDeveloperKey(wsUrl, { name: developerKeyName });
      setDeveloperKeysState(result);
      setCreatingKey(false);
      setDeveloperKeyName("default");
      setKeyQuery("");
      setKeyFilter("");
      if (result.issuedKey) {
        setRevealedKey(result.issuedKey);
      }
      toast.success("Argus API key created");
    } catch (nextError) {
      const message = (nextError as Error)?.message || String(nextError);
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }, [developerKeyName, wsUrl]);

  const revokeDeveloperKey = React.useCallback(async (keyId: string, trigger: HTMLElement) => {
    if (!wsUrl.trim()) return;
    const confirmed = await confirm({
      title: "Revoke Argus API key?",
      body: "Applications using this key will no longer be able to access the gateway.",
      confirmLabel: "Revoke key",
      tone: "destructive",
    }, trigger);
    if (!confirmed) return;
    setSaving(true);
    setError(null);
    try {
      const result = await revokeMyDeveloperKey(wsUrl, keyId);
      setDeveloperKeysState(result);
      setRevealedKey((entry) => entry?.keyId === keyId ? null : entry);
      toast.success("Argus API key revoked");
    } catch (nextError) {
      const message = (nextError as Error)?.message || String(nextError);
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }, [confirm, wsUrl]);

  const createChannel = React.useCallback(async () => {
    if (!wsUrl.trim()) return;
    const providerName = newName.trim();
    const providerBaseUrl = newBaseUrl.trim();
    const providerApiKey = newApiKey.trim();
    if (!providerName || !providerBaseUrl || !providerApiKey) {
      toast.error("Provider name, base URL, and API key are required");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const result = await createMyChannel(wsUrl, {
        name: providerName,
        baseUrl: providerBaseUrl,
        apiKey: providerApiKey,
      });
      applyChannels(result);
      resetNewChannelDraft();
      setAddingChannel(false);
      setProviderQuery("");
      toast.success("Provider added");
    } catch (nextError) {
      const message = (nextError as Error)?.message || String(nextError);
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }, [applyChannels, newApiKey, newBaseUrl, newName, resetNewChannelDraft, wsUrl]);

  const selectChannel = React.useCallback(async (target = selectedChannel) => {
    if (!target?.ready || loading || saving || !wsUrl.trim() || target.selected) return;
    setSaving(true);
    setError(null);
    try {
      const result = await selectMyChannel(wsUrl, target.channelId);
      applyChannels(result, target.channelId);
      toast.success("Default provider updated");
    } catch (nextError) {
      const message = (nextError as Error)?.message || String(nextError);
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }, [applyChannels, selectedChannel, wsUrl, saving, loading]);

  const saveName = React.useCallback(async () => {
    if (!selectedChannel || !selectedChannel.canRename || !wsUrl.trim()) return;
    if (!nameDraft.trim()) {
      toast.error("Name is required");
      return;
    }
    if (nameDraft.trim() === selectedChannel.name) return;
    setSaving(true);
    setError(null);
    try {
      const result = await renameMyChannel(wsUrl, selectedChannel.channelId, { name: nameDraft });
      applyChannels(result, selectedChannel.channelId);
      toast.success("Name updated");
    } catch (nextError) {
      const message = (nextError as Error)?.message || String(nextError);
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }, [applyChannels, nameDraft, selectedChannel, wsUrl]);

  const saveKey = React.useCallback(async () => {
    if (!selectedChannel || !selectedChannel.canSetKey || !wsUrl.trim()) return;
    if (!keyDraft.trim()) {
      toast.error("API key is required");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const result = await setMyChannelKey(wsUrl, selectedChannel.channelId, { apiKey: keyDraft });
      applyChannels(result, selectedChannel.channelId);
      toast.success("Key updated");
    } catch (nextError) {
      const message = (nextError as Error)?.message || String(nextError);
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }, [applyChannels, keyDraft, selectedChannel, wsUrl]);

  const clearKey = React.useCallback(async (trigger: HTMLElement) => {
    if (!selectedChannel || !selectedChannel.canClearKey || !wsUrl.trim()) return;
    if (selectedChannel.channelId === "0-0.pro" && !await confirm({
      title: "Disconnect 0-0?",
      body: translateNow("Argus will forget this key. To revoke it, open the API keys page on 0-0."),
      confirmLabel: "Disconnect",
      tone: "destructive",
    }, trigger)) return;
    setSaving(true);
    setError(null);
    try {
      const result = await clearMyChannelKey(wsUrl, selectedChannel.channelId);
      applyChannels(result, selectedChannel.channelId);
      toast.success("Key cleared");
    } catch (nextError) {
      const message = (nextError as Error)?.message || String(nextError);
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }, [applyChannels, confirm, selectedChannel, wsUrl]);

  const removeChannel = React.useCallback(async (trigger: HTMLElement) => {
    if (!selectedChannel || !selectedChannel.canDelete || !wsUrl.trim()) return;
    const confirmed = await confirm({
      title: "Delete provider?",
      body: translateNow("Delete {0}? Stored API key settings for this provider will be removed.", selectedChannel.name),
      confirmLabel: "Delete provider",
      tone: "destructive",
    }, trigger);
    if (!confirmed) return;
    setSaving(true);
    setError(null);
    try {
      const result = await deleteMyChannel(wsUrl, selectedChannel.channelId);
      applyChannels(result);
      toast.success("Provider deleted");
    } catch (nextError) {
      const message = (nextError as Error)?.message || String(nextError);
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }, [applyChannels, confirm, selectedChannel, wsUrl]);

  const term = keyQuery.trim().toLowerCase();
  const providerTerm = providerQuery.trim().toLowerCase();
  const matchingKeys = developerKeys.filter((key) =>
    (!keyFilter || keyState(key) === keyFilter) &&
    (!term || [key.name, key.keyId, key.tokenPreview].some((value) => value?.toLowerCase().includes(term))));
  const matchingChannels = channels.filter((row) => !providerTerm || [row.name, row.channelId, row.baseUrl]
    .some((value) => value?.toLowerCase().includes(providerTerm)));

  if (!user) return null;
  if (wrongAccount) return (
    <ConsoleShell title={t("API settings")}>
      <InlineError message={t("This browser is signed in to a different Argus account. Sign in to the account linked to Telegram and reopen API settings.")} />
    </ConsoleShell>
  );

  const connectButton = (
    <Button type="button" disabled={loading || saving || wrongAccount} onClick={() => void signIn()}>
      {t(zeroZero?.oauthConnected ? "Reconnect 0-0" : "Sign in with 0-0")}
    </Button>
  );

  return (
    <ConsoleShell title={t("API settings")} actions={
      <Button variant="secondary" disabled={loading || saving} onClick={() => void refresh({ notify: true })}>
        <RefreshCw className={cn(loading && "motion-safe:animate-spin")} />{t("Refresh")}
      </Button>
    }>
      {error && !selectedChannel && !addingChannel && !creatingKey && <InlineError message={error} />}
      {connectionNotice && <p role="status" className="text-sm">{t(connectionNotice)}</p>}
      {zeroZero && <section aria-label={t("0-0 connection")} className="panel flex flex-wrap items-center justify-between gap-4 p-5">
        <div className="min-w-0 flex-1 basis-72">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold">0-0</h2>
            <Badge tone={zeroZero.selected && zeroZero.ready ? "primary" : "default"}>
              {t(zeroZero.selected && zeroZero.ready ? "Default" : zeroZero.ready ? "Configured" : "Recommended")}
            </Badge>
          </div>
          <p className="mt-2 break-words text-sm text-muted-foreground">
            {t("Argus account · {0}", user.email || user.userId)}
          </p>
          <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
            {t(zeroZero.oauthConnected
              ? "Argus stores a dedicated key. Model usage is billed to your 0-0 account."
              : "Authorize 0-0 to create or reuse a dedicated key and set it as the default for all workspaces. Usage is billed to your 0-0 account.")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {zeroZero.ready && !zeroZero.selected && <Button variant="secondary" disabled={loading || saving} onClick={() => void selectChannel(zeroZero)}>{t("Set default")}</Button>}
          {connectButton}
        </div>
      </section>}
      {revealedKey && <section aria-label={t("New Argus API key")} className="panel relative grid gap-3 overflow-hidden border-primary/35 p-5">
        <BorderBeam size={100} colorFrom="#ffbb88" colorTo="#ff8047" />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">{t("New Argus API key")}</h2>
          <Button size="sm" variant="ghost" aria-label={t("Dismiss new API key")} onClick={() => setRevealedKey(null)}><X />{t("Dismiss")}</Button>
        </div>
        <p className="text-sm text-muted-foreground">{t("Save this key now. You won’t be able to see it again after leaving this page.")}</p>
        <div className="flex min-w-0 flex-wrap items-center gap-3 rounded-lg bg-canvas p-3">
          <code className="min-w-0 flex-1 font-mono text-[13px] break-all select-all">{revealedKey.token}</code>
          <Button size="sm" variant="secondary" onClick={() => copyText(revealedKey.token, "Argus API key")}><Copy />{t("Copy")}</Button>
        </div>
      </section>}
      <div className="grid min-w-0 gap-5">
        <ContentSection title="Argus API keys" icon={<KeyRound />} action={
          <Button ref={createKeyTrigger} disabled={loading || saving} aria-haspopup="dialog"
            onClick={() => { setError(null); setCreatingKey(true); }}><Plus />{t("Create key")}</Button>
        }>
          <DirectoryTools label="Search keys" query={keyQuery} onQuery={setKeyQuery} matched={matchingKeys.length} loading={loading && !developerKeysState} total={developerKeysState ? developerKeys.length : undefined}>
            <FilterMenu label="Filter by status" value={keyFilter} onChange={setKeyFilter} options={[
              { value: "", label: "All statuses" }, { value: "active", label: "Active" }, { value: "revoked", label: "Revoked" },
              { value: "expired", label: "Expired" }, { value: "inactive", label: "Inactive" },
            ]} />
          </DirectoryTools>
          <DataTable label="API keys" loading={loading && !developerKeysState} rows={matchingKeys} rowKey={(key) => key.keyId}
            empty={<EmptyState title={!developerKeysState ? "Key list unavailable" : developerKeys.length ? "No matching keys" : "No Argus API keys"} icon={<KeyRound />} />}
            columns={[
              { key: "name", label: "Key name", value: (key) => key.name, render: (key) =>
                <button type="button" className="row-title" aria-haspopup="dialog" onClick={(event) => {
                  keyTrigger.current = event.currentTarget;
                  setKeyDetail(key);
                }}>{key.name || key.keyId}</button> },
              { key: "preview", label: "Key preview", secondary: true, render: (key) => <code>{key.tokenPreview || "—"}</code> },
              { key: "status", label: "Status", value: keyState, render: (key) => <Status value={keyState(key)} /> },
              { key: "used", label: "Last used", secondary: true, value: (key) => key.lastUsedAtMs, render: (key) => formatWhen(key.lastUsedAtMs) },
              { key: "expires", label: "Expires", secondary: true, value: (key) => key.expiresAtMs, render: (key) => formatWhen(key.expiresAtMs) },
              { key: "actions", label: "Actions", className: "text-right", render: (key) => keyState(key) === "active" ?
                <Button size="sm" variant="destructive" disabled={loading || saving}
                  onClick={(event) => void revokeDeveloperKey(key.keyId, event.currentTarget)} title={t("Revoke")}><Trash2 /><span className="sr-only @xs:not-sr-only">{t("Revoke")}</span></Button> : "—" },
            ]} />
        </ContentSection>
        <FormDialog title={t("Create key")} open={creatingKey} busy={saving} finalFocus={() => createKeyTrigger.current}
          onOpenChange={(open) => { setCreatingKey(open); if (!open) { setError(null); setDeveloperKeyName("default"); } }}>
          <form className="section-stack" onSubmit={(event) => {
            event.preventDefault();
            if (!saving && !loading && developerKeyName.trim()) void createDeveloperKey();
          }}>
            <label className="field" htmlFor="developer-key-name">{t("Key name")}
              <Input id="developer-key-name" name="developer-key-name" value={developerKeyName} required
                onValueChange={setDeveloperKeyName} placeholder={t("e.g. Development")} autoComplete="off" spellCheck={false} />
            </label>
            {error && <InlineError message={error} />}
            <Button type="submit" disabled={loading || saving || !developerKeyName.trim()}><Plus />{t(saving ? "Creating…" : "Create key")}</Button>
          </form>
        </FormDialog>
        <FormDialog title={keyDetail?.name || t("Key details")} open={!!keyDetail} finalFocus={() => keyTrigger.current}
          onOpenChange={(open) => { if (!open) setKeyDetail(null); }}>
          {keyDetail && <div className="section-stack">
            <Status value={keyState(keyDetail)} />
            <div className="info-grid">
              <Fact label="Key ID" value={keyDetail.keyId} mono />
              <Fact label="Key preview" value={keyDetail.tokenPreview || "—"} mono />
              <Fact label="Created" value={formatWhen(keyDetail.createdAtMs)} />
              <Fact label="Last used" value={formatWhen(keyDetail.lastUsedAtMs)} />
              <Fact label="Expires" value={formatWhen(keyDetail.expiresAtMs)} />
              {keyDetail.revokedAtMs && <Fact label="Revoked" value={formatWhen(keyDetail.revokedAtMs)} />}
            </div>
          </div>}
        </FormDialog>

        <ContentSection
          title="LLM providers" icon={<Cable />}
          action={
            <Button
              ref={addProviderTrigger}
              type="button"
              variant={addingChannel ? "secondary" : "default"}
              disabled={loading || saving}
              aria-expanded={addingChannel}
              aria-haspopup="dialog"
              onClick={() => { setError(null); setAddingChannel(true); }}
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              {t("Add Provider")}
            </Button>
          }
        >
          <div className="mb-5 grid grid-cols-2 gap-4 border-b pb-5 @2xl:grid-cols-3">
            <Fact label="Default provider" value={channelsState?.currentChannel?.name || "—"} />
            <Fact label="Ready" value={channelsState ? `${readyCount} / ${channels.length}` : "—"} />
            <Fact label="Provider keys" value={channelsState ? String(keyedCount) : "—"} />
          </div>
          <FormDialog finalFocus={() => addProviderTrigger.current} title={t("Add provider")} open={addingChannel} busy={saving} onOpenChange={(open) => {
            setAddingChannel(open);
            if (!open) resetNewChannelDraft();
          }}>
            <form
              id="new-provider-form"
              className="grid min-w-0 gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                void createChannel();
              }}
            >
              <div className="grid gap-3">
                <LabeledInput
                  id="new-channel-name"
                  name="new-channel-name"
                  label={t("Provider")}
                  value={newName}
                  onValueChange={setNewName}
                  placeholder={t("Provider name")}
                  autoComplete="off"
                  spellCheck={false}
                />
                <LabeledInput
                  id="new-channel-base-url"
                  name="new-channel-base-url"
                  label={t("Base URL")}
                  value={newBaseUrl}
                  onValueChange={setNewBaseUrl}
                  placeholder="https://api.openai.com/v1"
                  type="url"
                  autoComplete="off"
                  spellCheck={false}
                />
                <LabeledInput
                  id="new-channel-api-key"
                  name="new-channel-api-key"
                  label={t("Provider API key")}
                  value={newApiKey}
                  onValueChange={setNewApiKey}
                  placeholder="sk-…"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                />
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="submit" disabled={loading || saving}>
                    <Plus className="h-4 w-4" />
                    {t("Add Provider")}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={loading || saving}
                    onClick={() => {
                      setAddingChannel(false);
                      resetNewChannelDraft();
                    }}
                  >
                    {t("Cancel")}
                  </Button>
                </div>
              </div>
              {error ? <InlineError message={error} /> : null}
            </form>
          </FormDialog>

          <DirectoryTools label="Search providers" query={providerQuery} onQuery={setProviderQuery} matched={matchingChannels.length} loading={loading && !channelsState} total={channelsState ? channels.length : undefined} />
          <DataTable label="LLM providers" loading={loading && !channelsState} rows={matchingChannels} rowKey={(row) => row.channelId}
            empty={<EmptyState title={!channelsState ? "Provider list unavailable" : channels.length ? "No matching providers" : "No providers"} icon={<Cable />} />}
            columns={[
              { key: "name", label: "Provider", value: (row) => row.name, render: (row) => <button type="button" className="row-title"
                aria-haspopup="dialog" onClick={(event) => openChannel(row, event.currentTarget)}>{row.name}</button> },
              { key: "status", label: "Status", value: (row) => providerStatus(row).label, render: (row) => <Badge tone={providerStatus(row).tone}>{t(providerStatus(row).label)}</Badge> },
              { key: "endpoint", label: "Base URL", secondary: true, value: (row) => row.baseUrl, render: (row) => row.baseUrl || "—" },
              { key: "key", label: "API key", secondary: true, render: (row) => row.apiKeyMasked || t(row.hasApiKey ? "Configured" : "Not set") },
              { key: "actions", label: "Actions", className: "text-right", render: (row) => <div className="row-actions">
                {row.selected ? <Badge tone="primary">{t("Default")}</Badge> :
                 row.ready && <Button variant="secondary" size="sm" disabled={loading || saving} onClick={() => void selectChannel(row)}>{t("Set default")}</Button>}
                <RecordMenu label={row.name} onView={(trigger) => openChannel(row, trigger)} />
              </div> },
            ]} />
        </ContentSection>
      </div>

      <FormDialog
        title={selectedChannel?.name || t("Provider details")}
        open={Boolean(selectedChannel)}
        onOpenChange={(open) => { if (!open) closeChannel(); }}
        finalFocus={() => detailTrigger.current?.isConnected ? detailTrigger.current : addProviderTrigger.current}
        busy={saving}
        wide
      >
        {selectedChannel ? (
          <div className="grid min-w-0 gap-6">
            {error ? <InlineError message={error} /> : null}
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 border-b pb-4">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone="default">{channelKind(selectedChannel)}</Badge>
                </div>
                <div className="mt-2 wrap-anywhere font-mono text-xs text-muted-foreground">
                  {selectedChannel.baseUrl || t("No base URL")}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {!selectedChannel.selected ? (
                  <Button
                    type="button"
                    size="sm"
                    disabled={loading || saving || !selectedChannel.ready}
                    onClick={() => void selectChannel()}
                  >
                    <Check className="h-4 w-4" />
                    {t("Set as Default")}
                  </Button>
                ) : (
                  <Badge tone="primary">{t("Default provider")}</Badge>
                )}
                {selectedChannel.canDelete ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={loading || saving}
                    onClick={(event) => void removeChannel(event.currentTarget)}
                    className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                  >
                    <Trash2 className="h-4 w-4" />
                    {t("Delete Provider")}
                  </Button>
                ) : null}
              </div>
            </div>

            <div className="grid min-w-0 gap-6 @2xl:grid-cols-2">
              <div className="grid min-w-0 content-start gap-5">
                <div>
                  <SectionHeading title={t("Status")} />
                  <dl className="mt-3 rounded-xl border bg-canvas/60 px-4">
                    <DetailRow label={t("State")} value={t(selectedChannel.reason && !selectedChannel.ready && selectedChannel.channelId !== "0-0.pro" ? selectedChannel.reason : providerStatus(selectedChannel).label)} />
                    <DetailRow label={t("Provider ID")} value={selectedChannel.channelId} mono />
                    <DetailRow label={t("Type")} value={channelKind(selectedChannel)} />
                    <DetailRow label={t("Models endpoint")} value={selectedChannel.modelsUrl || "—"} mono />
                  </dl>
                </div>

                {selectedChannel.canRename ? (
                  <form
                    className="grid gap-3"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void saveName();
                    }}
                  >
                    <SectionHeading title={t("Provider name")} />
                    <div className="grid gap-2">
                      <Input
                        id="selected-channel-name" aria-label={t("Provider name")}
                        name="selected-channel-name"
                        value={nameDraft}
                        onValueChange={setNameDraft}
                        placeholder={t("Provider name…")}
                        autoComplete="off"
                        spellCheck={false}
                      />
                      <Button
                        type="submit"
                        variant="secondary"
                        disabled={loading || saving || !nameDraft.trim() || nameDraft.trim() === selectedChannel.name}
                      >
                        <Pencil className="h-4 w-4" />
                        {t("Rename")}
                      </Button>
                    </div>
                  </form>
                ) : null}
              </div>

              <form
                className="grid min-w-0 content-start gap-4 rounded-xl bg-canvas p-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  void saveKey();
                }}
              >
                <div className="grid gap-3">
                  <div>
                    <SectionHeading title={t("Provider API key")} />
                    <div className="mt-1 text-sm text-muted-foreground">
                      {t("Stored key ·")} {selectedChannel.apiKeyMasked || (selectedChannel.hasApiKey ? t("set") : t("none"))}
                    </div>
                  </div>
                  {selectedChannel.canClearKey ? (
                    <Button type="button" size="sm" variant="secondary" disabled={loading || saving} onClick={(event) => void clearKey(event.currentTarget)}>
                      {t(selectedChannel.channelId === "0-0.pro" ? "Disconnect" : "Remove Key")}
                    </Button>
                  ) : null}
                </div>

                {selectedChannel.channelId === "0-0.pro" ? (
                  <div className="flex flex-wrap items-center gap-3">
                    {connectButton}
                    <a className="text-sm underline" href="https://0-0.pro/keys" target="_blank" rel="noreferrer">{t("Manage keys on 0-0")}</a>
                  </div>
                ) : selectedChannel.canSetKey ? (
                  <div className="grid gap-2">
                    <label htmlFor="selected-channel-api-key" className="text-xs font-medium text-muted-foreground">
                      {t("New API key")}
                    </label>
                    <div className="grid gap-2">
                      <Input
                        id="selected-channel-api-key"
                        name="selected-channel-api-key"
                        value={keyDraft}
                        onValueChange={setKeyDraft}
                        placeholder={selectedChannel.hasApiKey ? t("Paste replacement key…") : t("Paste API key…")}
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                      />
                      <Button type="submit" disabled={loading || saving || !keyDraft.trim()}>
                        <KeyRound className="h-4 w-4" />
                        {t("Save API Key")}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="text-sm leading-6 text-muted-foreground">
                    {t("This provider is managed by the gateway.")}
                  </div>
                )}
              </form>
            </div>
          </div>
        ) : null}
      </FormDialog>
      {confirmDialog}
    </ConsoleShell>
  );
}

function SectionHeading({ title }: { title: string }) {
  return <h3 className="text-[15px] font-semibold tracking-tight">{title}</h3>;
}

function DetailRow({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="grid gap-2 border-b py-3 last:border-0">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className={cn("min-w-0 break-words text-sm font-medium leading-6 text-foreground", mono ? "font-mono text-[12.5px]" : null)}>
        {value}
      </dd>
    </div>
  );
}

function LabeledInput({
  id,
  label,
  className,
  ...props
}: React.ComponentProps<typeof Input> & { id: string; label: string }) {
  return (
    <div className={cn("grid gap-1.5", className)}>
      <label htmlFor={id} className="text-xs font-medium text-muted-foreground">
        {label}
      </label>
      <Input id={id} {...props} />
    </div>
  );
}
