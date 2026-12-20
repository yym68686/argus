"use client";

import * as React from "react";
import { Cable, Check, Copy, KeyRound, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { copyText } from "@/components/argus-ui/clipboard";
import { toast } from "@/components/argus-ui/notifications";

import { BorderBeam } from "@/components/magicui/border-beam";
import { FormDialog } from "@/components/argus-ui/form-dialog";
import { RecordRow } from "@/components/argus-ui/record-menu";
import { useConfirmDialog } from "@/components/confirm-dialog";
import { useAuth } from "@/components/admin-gate";
import { Badge, EmptyState, Fact, InlineError, ContentSection, Skeleton } from "@/components/console-primitives";
import { ConsoleShell } from "@/components/console-shell";
import { Button, Input } from "@/components/argus-ui/controls";
import type { AdminChannelEntry } from "@/lib/admin";
import type { IssuedDeveloperApiKey } from "@/lib/auth";
import { formatWhen } from "@/lib/format";
import { loadJustIssuedDeveloperKey, storeJustIssuedDeveloperKey, useGatewayWsUrlState } from "@/lib/gateway";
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
import { cn } from "@/lib/utils";

function channelKind(channel: AdminChannelEntry): string {
  return channel.builtinKind || channel.kind || (channel.isBuiltin ? "builtin" : "custom");
}

function providerStatus(channel: AdminChannelEntry): { label: string; tone: "success" | "warning" | "default" } {
  if (channel.ready) return { label: "ready", tone: "success" };
  if (channel.disabledByAdmin) return { label: "disabled", tone: "default" };
  if (!channel.hasApiKey && channel.canSetKey) return { label: "needs key", tone: "warning" };
  return { label: "pending", tone: "default" };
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

export default function ApiKeysPage() {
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
  const [revealedKey, setRevealedKey] = React.useState<(DeveloperKeyEntry & { token: string }) | null>(() => {
    const justIssued = loadJustIssuedDeveloperKey<IssuedDeveloperApiKey>();
    return justIssued?.token ? justIssued : null;
  });

  React.useEffect(() => {
    if (revealedKey) storeJustIssuedDeveloperKey(null);
  }, [revealedKey]);

  const [nameDraft, setNameDraft] = React.useState("");
  const [keyDraft, setKeyDraft] = React.useState("");
  const [addingChannel, setAddingChannel] = React.useState(false);
  const [newName, setNewName] = React.useState("");
  const [newBaseUrl, setNewBaseUrl] = React.useState("");
  const [newApiKey, setNewApiKey] = React.useState("");

  const channels = React.useMemo(() => channelsState?.channels ?? [], [channelsState?.channels]);
  const developerKeys = React.useMemo(() => developerKeysState?.keys ?? [], [developerKeysState?.keys]);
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
        const [nextChannelsState, nextDeveloperKeysState] = await Promise.all([
          fetchMyChannels(wsUrl),
          fetchMyDeveloperKeys(wsUrl),
        ]);
        applyChannels(nextChannelsState);
        setDeveloperKeysState(nextDeveloperKeysState);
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
    if (!wsUrl.trim()) return;
    const run = async () => {
      await Promise.resolve();
      await refresh({ notify: false });
    };
    void run();
  }, [refresh, wsUrl]);

  const createDeveloperKey = React.useCallback(async () => {
    if (!wsUrl.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const result = await createMyDeveloperKey(wsUrl, { name: developerKeyName });
      setDeveloperKeysState(result);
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
      toast.success("Provider added");
    } catch (nextError) {
      const message = (nextError as Error)?.message || String(nextError);
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }, [applyChannels, newApiKey, newBaseUrl, newName, resetNewChannelDraft, wsUrl]);

  const selectChannel = React.useCallback(async () => {
    if (!selectedChannel || !wsUrl.trim() || selectedChannel.selected) return;
    setSaving(true);
    setError(null);
    try {
      const result = await selectMyChannel(wsUrl, selectedChannel.channelId);
      applyChannels(result, selectedChannel.channelId);
      toast.success("Default provider updated");
    } catch (nextError) {
      const message = (nextError as Error)?.message || String(nextError);
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }, [applyChannels, selectedChannel, wsUrl]);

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

  const clearKey = React.useCallback(async () => {
    if (!selectedChannel || !selectedChannel.canClearKey || !wsUrl.trim()) return;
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
  }, [applyChannels, selectedChannel, wsUrl]);

  const removeChannel = React.useCallback(async (trigger: HTMLElement) => {
    if (!selectedChannel || !selectedChannel.canDelete || !wsUrl.trim()) return;
    const confirmed = await confirm({
      title: "Delete provider?",
      body: `Delete ${selectedChannel.name}? Stored API key settings for this provider will be removed.`,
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

  if (!user) return null;

  return (
    <ConsoleShell title="API Keys" actions={
      <Button variant="secondary" disabled={loading || saving} onClick={() => void refresh({ notify: true })}>
        <RefreshCw className={cn(loading && "motion-safe:animate-spin")} />Refresh
      </Button>
    }>
      {error && !selectedChannel && !addingChannel && <InlineError message={error} />}
      {revealedKey && <section aria-label="New Argus API key" className="panel relative grid gap-3 overflow-hidden border-primary/35 p-5">
        <BorderBeam size={100} colorFrom="#ffbb88" colorTo="#ff8047" />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">New Argus API key</h2>
          <Button size="sm" variant="ghost" aria-label="Dismiss new API key" onClick={() => setRevealedKey(null)}><X />Dismiss</Button>
        </div>
        <p className="text-sm text-muted-foreground">Save this key now. You won’t be able to see it again after leaving this page.</p>
        <div className="flex min-w-0 flex-wrap items-center gap-3 rounded-lg bg-canvas p-3">
          <code className="min-w-0 flex-1 font-mono text-[13px] break-all select-all">{revealedKey.token}</code>
          <Button size="sm" variant="secondary" onClick={() => copyText(revealedKey.token, "Argus API key")}><Copy />Copy</Button>
        </div>
      </section>}
      <div className="grid min-w-0 items-start gap-5 @4xl:grid-cols-2">
        <ContentSection title="Argus API keys" icon={<KeyRound />} subtitle="Use these keys to connect apps to Argus.">
          <form className="mb-5 flex flex-wrap items-end gap-2 border-b pb-5" onSubmit={(event) => {
            event.preventDefault();
            if (!saving && !loading) void createDeveloperKey();
          }}>
            <label className="field min-w-32 flex-1" htmlFor="developer-key-name">Key name
              <Input id="developer-key-name" name="developer-key-name" value={developerKeyName}
                onValueChange={setDeveloperKeyName} placeholder="e.g. Development" autoComplete="off" spellCheck={false} />
            </label>
            <Button type="submit" disabled={loading || saving}><Plus />Create key</Button>
          </form>
          {loading && !developerKeysState ? <Skeleton className="h-24" /> : developerKeys.length ? (
            <ul className="record-stack">
              {developerKeys.map((key) => {
                const active = key.active !== false && !key.revokedAtMs;
                return (
                  <li key={key.keyId} className="record-item">
                    <div className="grid min-w-0 flex-1 gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium wrap-anywhere">{key.name}</span>
                        <Badge tone={active ? "success" : "default"}>{active ? "active" : "revoked"}</Badge>
                      </div>
                      <p className="font-mono text-xs text-muted-foreground">{key.keyId}{key.tokenPreview && " · " + key.tokenPreview}</p>
                      {key.lastUsedAtMs && <p className="text-xs text-muted-foreground">Last used {formatWhen(key.lastUsedAtMs)}</p>}
                      {key.expiresAtMs && <p className="text-xs text-warning">Expires {formatWhen(key.expiresAtMs)}</p>}
                    </div>
                    {active && <Button size="sm" variant="destructive" disabled={loading || saving}
                      onClick={(event) => void revokeDeveloperKey(key.keyId, event.currentTarget)}>
                      <Trash2 />Revoke
                    </Button>}
                  </li>
                );
              })}
            </ul>
          ) : <EmptyState title="No Argus API keys" icon={<KeyRound />} />}
        </ContentSection>

        <ContentSection
          title="LLM providers" icon={<Cable />}
          subtitle="Manage the upstream services your agents use."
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
              Add Provider
            </Button>
          }
        >
          <div className="mb-5 grid grid-cols-2 gap-4 border-b pb-5 @2xl:grid-cols-3">
            <Fact label="Default provider" value={channelsState?.currentChannel?.name || "—"} />
            <Fact label="Ready" value={`${readyCount} / ${channels.length}`} />
            <Fact label="Provider keys" value={String(keyedCount)} />
          </div>
          <FormDialog finalFocus={() => addProviderTrigger.current} title="Add provider" open={addingChannel} busy={saving} onOpenChange={(open) => {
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
                  label="Provider"
                  value={newName}
                  onValueChange={setNewName}
                  placeholder="Provider name"
                  autoComplete="off"
                  spellCheck={false}
                />
                <LabeledInput
                  id="new-channel-base-url"
                  name="new-channel-base-url"
                  label="Base URL"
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
                  label="Provider API key"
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
                    Add Provider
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
                    Cancel
                  </Button>
                </div>
              </div>
              {error ? <InlineError message={error} /> : null}
            </form>
          </FormDialog>

          {loading && !channelsState ? <Skeleton className="h-24" /> : channels.length ? (
            <ul className="record-stack">
              {channels.map((channel) => {
                const status = providerStatus(channel);
                return (
                  <RecordRow icon={<Cable />} key={channel.channelId} label={channel.name} id={channel.channelId}
                    onView={(trigger) => openChannel(channel, trigger)}>
                    {channel.selected ? <Badge tone="primary">default</Badge> : null}
                    <Badge tone={status.tone}>{status.label}</Badge>
                    <Badge tone={channel.hasApiKey ? "success" : "default"}>
                      {channel.hasApiKey ? "key" : "no key"}
                    </Badge>
                  </RecordRow>
                );
              })}
            </ul>
          ) : <EmptyState title="No providers" body="Add a provider to configure its endpoint and API key." icon={<Cable />} />}
        </ContentSection>
      </div>

      <FormDialog
        title={selectedChannel?.name || "Provider details"}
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
                  {selectedChannel.baseUrl || "No base URL"}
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
                    Set as Default
                  </Button>
                ) : (
                  <Badge tone="primary">Default provider</Badge>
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
                    Delete Provider
                  </Button>
                ) : null}
              </div>
            </div>

            <div className="grid min-w-0 gap-6 @2xl:grid-cols-2">
              <div className="grid min-w-0 content-start gap-5">
                <div>
                  <SectionHeading title="Status" />
                  <dl className="mt-3 rounded-xl border bg-canvas/60 px-4">
                    <DetailRow label="State" value={selectedChannel.ready ? "ready" : selectedChannel.reason || "pending"} />
                    <DetailRow label="Provider ID" value={selectedChannel.channelId} mono />
                    <DetailRow label="Type" value={channelKind(selectedChannel)} />
                    <DetailRow label="Models endpoint" value={selectedChannel.modelsUrl || "—"} mono />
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
                    <SectionHeading title="Provider name" />
                    <div className="grid gap-2">
                      <Input
                        id="selected-channel-name" aria-label="Provider name"
                        name="selected-channel-name"
                        value={nameDraft}
                        onValueChange={setNameDraft}
                        placeholder="Provider name…"
                        autoComplete="off"
                        spellCheck={false}
                      />
                      <Button
                        type="submit"
                        variant="secondary"
                        disabled={loading || saving || !nameDraft.trim() || nameDraft.trim() === selectedChannel.name}
                      >
                        <Pencil className="h-4 w-4" />
                        Rename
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
                    <SectionHeading title="Provider API key" />
                    <div className="mt-1 text-sm text-muted-foreground">
                      Stored key · {selectedChannel.apiKeyMasked || (selectedChannel.hasApiKey ? "set" : "none")}
                    </div>
                  </div>
                  {selectedChannel.canClearKey ? (
                    <Button type="button" size="sm" variant="secondary" disabled={loading || saving} onClick={() => void clearKey()}>
                      Remove Key
                    </Button>
                  ) : null}
                </div>

                {selectedChannel.canSetKey ? (
                  <div className="grid gap-2">
                    <label htmlFor="selected-channel-api-key" className="text-xs font-medium text-muted-foreground">
                      New API key
                    </label>
                    <div className="grid gap-2">
                      <Input
                        id="selected-channel-api-key"
                        name="selected-channel-api-key"
                        value={keyDraft}
                        onValueChange={setKeyDraft}
                        placeholder={selectedChannel.hasApiKey ? "Paste replacement key…" : "Paste API key…"}
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                      />
                      <Button type="submit" disabled={loading || saving || !keyDraft.trim()}>
                        <KeyRound className="h-4 w-4" />
                        Save API Key
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="text-sm leading-6 text-muted-foreground">
                    This provider is managed by the gateway.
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
