"use client";

import { useState } from "react";
import { ArrowDown, ArrowUp, ArrowUpToLine, ListOrdered, Plus, Save, X } from "lucide-react";
import { ContentSection, InlineError } from "@/components/console-primitives";
import { Button, Input, Select } from "@/components/argus-ui/controls";
import { toast } from "@/components/argus-ui/notifications";
import { useT } from "@/lib/i18n";
import type { ModelSettings } from "@/lib/admin";
import { gatewayFetchJson } from "@/lib/gateway";

const path = "/admin/settings/models";

export function ModelPreferences({ wsUrl, saved, sources, onSave }: {
  wsUrl: string;
  saved: ModelSettings;
  sources: { id: string; name: string }[];
  onSave: (next: ModelSettings) => void;
}) {
  const t = useT();
  const [order, setOrder] = useState(saved.order);
  const [defaultModel, setDefault] = useState(saved.defaultModel);
  const [source, setSource] = useState(sources[0]?.id || "");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState<"load" | "save" | null>(null);
  const changed = saved.defaultModel !== defaultModel || JSON.stringify(saved.order) !== JSON.stringify(order);

  function add(models: string[]) {
    const next = [...new Set([...order, ...models])];
    if (next.length > 500) return setError(t("Add up to 500 models."));
    if (next.length === order.length) return setError(t("These models are already listed."));
    setError("");
    setOrder(next);
  }

  function move(from: number, to: number) {
    const next = [...order];
    next.splice(to, 0, ...next.splice(from, 1));
    setOrder(next);
  }

  async function load() {
    setPending("load");
    setError("");
    try {
      const result = await gatewayFetchJson<{ models: string[] }>(wsUrl, path + "?sessionId=" + encodeURIComponent(source));
      add(result.models);
    } catch {
      setError(t("Could not load this workspace’s models. Try again or add a model ID."));
    } finally {
      setPending(null);
    }
  }

  async function save() {
    setPending("save");
    setError("");
    try {
      const result = await gatewayFetchJson<ModelSettings>(wsUrl, path, {
        method: "PUT", body: JSON.stringify({ order, defaultModel }),
      });
      onSave(result);
      toast.success(t("Changes saved"));
    } catch {
      setError(t("Could not save model settings. Your changes are still here."));
    } finally {
      setPending(null);
    }
  }

  return <ContentSection title="Model settings" icon={<ListOrdered />} contentClassName="@container grid gap-4">
    <fieldset disabled={!!pending} className="grid min-w-0 gap-4">
      <Select label={t("Global default model")} value={defaultModel ?? ""} onValueChange={id => setDefault(id || null)}
        disabled={!!pending} options={[{ value: "", label: t("Use workspace default") }, ...order.map(id => ({ value: id, label: id }))]} />
      <p className="-mt-2 text-sm text-muted-foreground">
        {t("Used for Telegram and new workbench chats when available. Personal model choices take priority.")}
      </p>
      <div className="grid min-w-0 gap-2 border-t pt-4">
        <h3 className="text-sm font-semibold">{t("Telegram model order")}</h3>
        <p className="text-sm text-muted-foreground">
          {t("Listed models appear first. Other available models keep their original order. Removing a model here only unpins it.")}
        </p>
      </div>
      {sources.length > 0 && <div className="grid min-w-0 items-end gap-2 @sm:grid-cols-[minmax(0,1fr)_auto]">
        <Select label={t("My workspace")} value={source} onValueChange={setSource} disabled={!!pending}
          options={sources.map(s => ({ value: s.id, label: s.name + " · " + s.id }))} />
        <Button variant="secondary" disabled={!!pending || !source} onClick={load}>
          {pending === "load" ? t("Loading…") : t("Import models")}
        </Button>
      </div>}
      <form className="flex min-w-0 items-end gap-2" onSubmit={e => {
        e.preventDefault();
        if (!/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/.test(name.trim())) return setError(t("Invalid model ID."));
        add([name.trim()]);
        setName("");
      }}>
        <label className="field min-w-0 flex-1">{t("Model ID")}
          <Input value={name} onValueChange={setName} maxLength={128} placeholder="gpt-6.3-astra" />
        </label>
        <Button variant="secondary" type="submit" disabled={!!pending || !name.trim()}><Plus />{t("Add model")}</Button>
      </form>
      {error && <InlineError message={error} />}
      {order.length > 0 && <ol aria-label={t("Telegram model order")} className="max-h-80 min-w-0 divide-y overflow-y-auto rounded-xl border">
        {order.map((id, i) => <li key={id} className="flex min-w-0 items-center gap-1 px-2 py-1">
          <span className="w-5 shrink-0 text-center text-xs text-muted-foreground tabular-nums">{i + 1}</span>
          <span className="min-w-0 flex-1 text-sm wrap-anywhere">{id}
            {id === defaultModel && <span className="block text-xs text-highlight">{t("Global default model")}</span>}
          </span>
          {([
            ["Move {0} to top", ArrowUpToLine, 0, i === 0],
            ["Move {0} up", ArrowUp, i - 1, i === 0],
            ["Move {0} down", ArrowDown, i + 1, i === order.length - 1],
          ] as const).map(([label, Icon, to, disabled]) =>
            <Button key={label} size="icon" variant="ghost" aria-label={t(label, id)} title={t(label, id)}
              disabled={!!pending || disabled} onClick={() => move(i, to)}><Icon /></Button>)}
          <Button size="icon" variant="ghost" aria-label={t("Unpin {0}", id)} title={t("Unpin {0}", id)}
            onClick={() => {
              if (defaultModel === id) setDefault(null);
              setOrder(order.filter(item => item !== id));
            }}><X /></Button>
        </li>)}
      </ol>}
      <div className="action-bar">
        <Button onClick={save} disabled={!!pending || !changed}><Save />{t("Save model settings")}</Button>
        <Button variant="ghost" disabled={!!pending || !changed} onClick={() => {
          setError(""); setName(""); setOrder(saved.order); setDefault(saved.defaultModel);
        }}>{t("Discard changes")}</Button>
      </div>
    </fieldset>
  </ContentSection>;
}
