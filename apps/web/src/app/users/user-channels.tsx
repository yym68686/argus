"use client";

import { useEffect, useRef, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button, Input, Select } from "@/components/argus-ui/controls";
import { toast } from "@/components/argus-ui/notifications";
import { useConfirmDialog } from "@/components/confirm-dialog";
import { Badge, InlineError } from "@/components/console-primitives";
import { providerStatus, type AdminChannelEntry, type UserChannelsResponse } from "@/lib/admin";
import { gatewayFetchJson } from "@/lib/gateway";
import { useT } from "@/lib/i18n";

type Props = { url: string; userId: number; busy: boolean; setBusy: (saving: boolean) => void };

export function UserChannels({ url, userId, busy, setBusy }: Props) {
  const t = useT();
  const { confirm, confirmDialog } = useConfirmDialog();
  const [data, setData] = useState<UserChannelsResponse>();
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [chosen, setChosen] = useState("");
  const root = "/admin/users/" + userId + "/channels";
  const currentId = data?.currentChannelId ?? data?.channels.find((c) => c.selected)?.channelId;
  const channel = data?.channels.find((item) => item.channelId === (chosen || currentId || data.channels[0]?.channelId));
  const adding = chosen === "+";
  const path = root + "/" + encodeURIComponent(channel?.channelId ?? "");
  const active = channel?.channelId === currentId;
  const status = channel && providerStatus(channel);

  useEffect(() => {
    const controller = new AbortController();
    gatewayFetchJson<UserChannelsResponse>(url, root, { signal: controller.signal })
      .then((next) => {
        if (next.userId !== userId) throw new Error("Provider list unavailable");
        if (!controller.signal.aborted) setData(next);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(err.message);
      });
    return () => controller.abort();
  }, [root, url, userId, reload]);

  function choose(id: string) {
    setChosen(id);
    setError("");
  }

  async function write(endpoint: string, method: string, fields?: Record<string, string>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const next = await gatewayFetchJson<UserChannelsResponse & { createdChannelId?: string }>(url, endpoint, {
        method, body: fields && JSON.stringify(fields),
      });
      if (next.userId !== userId) throw new Error("Provider list unavailable");
      setData(next);
      choose(next.createdChannelId ?? (next.channels.some((c) => c.channelId === chosen) ? chosen : ""));
      toast.success(t("Changes saved"));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function remove(keyOnly: boolean) {
    if (!channel) return;
    const disconnect = channel.channelId === "0-0.pro";
    if (await confirm({
      title: keyOnly ? (disconnect ? "Disconnect 0-0?" : "Clear API key?") : "Delete channel?",
      body: keyOnly ? t("Remove the stored key for {0} from this account?", channel.name)
        : t("Delete {0}? Stored API key settings for this provider will be removed.", channel.name),
      confirmLabel: keyOnly ? (disconnect ? "Disconnect" : "Remove Key") : "Delete",
      tone: "destructive",
    })) await write(path + (keyOnly ? "/key" : ""), "DELETE");
  }

  if (!data) return error ? (
    <div className="grid gap-3">
      <InlineError message={error} />
      <Button variant="secondary" onClick={() => { setError(""); setReload(reload + 1); }}>{t("Retry")}</Button>
    </div>
  ) : <p role="status" className="text-sm text-muted-foreground">{t("Loading…")}</p>;

  return (
    <div className="grid min-w-0 gap-4">
      <div className="flex min-w-0 items-end gap-2">
        <Select className="min-w-0 flex-1" label={t("Channel")} value={channel?.channelId ?? ""}
          placeholder={t("New channel")} disabled={busy || adding} onValueChange={choose}
          options={data.channels.map((c) => ({
            label: c.selected ? "✓ " + c.name : c.name, value: c.channelId,
          }))} />
        <Button variant="secondary" className="h-11" disabled={busy || adding} onClick={() => choose("+")}>
          <Plus />{t("New channel")}
        </Button>
      </div>
      {channel && status && (
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={status.tone}>{t(status.label)}</Badge>
          {active ? <Badge tone="primary">{t("Default")}</Badge> : channel.ready && (
            <Button className="ml-auto" size="sm" variant="secondary" disabled={busy}
              onClick={() => void write(path + "/select", "POST")}>{t("Set default")}</Button>
          )}
        </div>
      )}
      {error && (
        <div className="grid gap-2">
          <InlineError message={error} />
          <Button variant="secondary" size="sm" className="justify-self-end" onClick={() => {
            choose("");
            setData(undefined);
            setReload(reload + 1);
          }}>{t("Refresh")}</Button>
        </div>
      )}
      {adding || channel?.kind === "custom" ? (
        <ChannelForm key={JSON.stringify([channel?.channelId, channel?.baseUrl, channel?.name, channel?.hasApiKey])}
          channel={channel} busy={busy}
          cancel={() => choose("")}
          save={(fields) => write(adding ? root : path, adding ? "POST" : "PATCH", fields)} />
      ) : channel && (
        <div className="grid min-w-0 gap-3 border-t pt-4 text-sm">
          <div className="field">{t("Base URL")}<span className="font-mono text-xs wrap-anywhere">{channel.baseUrl || "—"}</span></div>
          <div className="field">{t("API key")}<span className="font-mono text-xs">{channel.apiKeyMasked || t(channel.hasApiKey ? "Configured" : "Not set")}</span></div>
          <p className="text-muted-foreground">{t(channel.channelId === "gateway"
            ? "The gateway is shared. Add a custom channel for a different URL or key."
            : "This channel uses the user’s 0-0 login. The user can reconnect in API settings.")}</p>
        </div>
      )}
      {channel && (channel.canDelete || channel.canClearKey) && (
        <div className="flex flex-wrap justify-between gap-2 border-t pt-4">
          {channel.canClearKey && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void remove(true)}>
            {t(channel.channelId === "0-0.pro" ? "Disconnect" : "Remove Key")}
          </Button>}
          {channel.canDelete && <Button size="sm" className="ml-auto" variant="destructive" disabled={busy} onClick={() => void remove(false)}>
            <Trash2 />{t("Delete channel")}
          </Button>}
        </div>
      )}
      {confirmDialog}
    </div>
  );
}

function ChannelForm({ channel, busy, save, cancel }: {
  channel?: AdminChannelEntry; busy: boolean; save: (fields: Record<string, string>) => Promise<void>; cancel: () => void;
}) {
  const t = useT();
  const keyInput = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(channel?.name ?? "");
  const [baseUrl, setBaseUrl] = useState(channel?.baseUrl ?? "");
  const [hasInput, setHasInput] = useState(false);
  const addressChanged = baseUrl.trim() !== channel?.baseUrl;
  const replaceKey = !!channel?.hasApiKey && addressChanged;
  const dirty = addressChanged || name.trim() !== channel?.name || hasInput;
  return (
    <form className="grid min-w-0 gap-4 border-t pt-4" autoComplete="off" onSubmit={(event) => {
      event.preventDefault();
      const input = keyInput.current;
      if (!input || busy) return;
      const fields: Record<string, string> = {};
      if (name.trim() !== channel?.name) fields.name = name.trim();
      if (addressChanged) fields.baseUrl = baseUrl.trim();
      if (input.value.trim()) fields.apiKey = input.value.trim();
      if (!Object.keys(fields).length) return;
      if (channel?.baseUrl) fields.expectedBaseUrl = channel.baseUrl;
      input.value = "";
      setHasInput(false);
      void save(fields);
    }}>
      <label className="field">
        {t("Channel name")}
        <Input required maxLength={64} pattern="[a-zA-Z0-9][a-zA-Z0-9._\-]{0,63}" disabled={busy}
          placeholder="my-provider" value={name} onValueChange={setName} />
      </label>
      <label className="field">
        {t("Base URL")}
        <Input type="url" inputMode="url" required pattern="https://.+" spellCheck={false} disabled={busy}
          placeholder="https://api.example.com/v1" value={baseUrl} onValueChange={setBaseUrl} />
      </label>
      <div className="grid min-w-0 gap-1.5">
        <label className="field">
          <span className="flex flex-wrap items-center justify-between gap-2">{t("API key")}
            {channel && <span className="font-mono text-xs font-normal text-muted-foreground">
              {channel.apiKeyMasked || t(channel.hasApiKey ? "Configured" : "Not set")}
            </span>}
          </span>
          <Input ref={keyInput} type="password" autoComplete="new-password" spellCheck={false}
            onValueChange={(value) => setHasInput(!!value.trim())}
            aria-label={t("API key")} disabled={busy} required={!channel || replaceKey}
            placeholder={t(channel?.hasApiKey ? "Paste replacement key…" : "Paste API key…")} />
        </label>
        {channel?.hasApiKey && <p className="text-xs leading-relaxed text-muted-foreground">
          {t(replaceKey ? "Enter a new API key when changing the base URL." : "Leave blank to keep the stored key.")}
        </p>}
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        {!channel && <Button variant="secondary" disabled={busy} onClick={cancel}>{t("Cancel")}</Button>}
        <Button type="submit" disabled={busy || !name.trim() || !baseUrl.trim() || !dirty || ((!channel || replaceKey) && !hasInput)}>
          {t(channel ? "Save changes" : "Create channel")}
        </Button>
      </div>
    </form>
  );
}
