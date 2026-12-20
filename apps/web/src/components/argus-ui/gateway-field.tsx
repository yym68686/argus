"use client";

import { useT } from "@/lib/i18n";
import { useState } from "react";
import { Globe, RotateCcw } from "lucide-react";
import { Button, Input } from "./controls";
import { useConfirmDialog } from "@/components/confirm-dialog";
import { clearGatewayAuthToken, defaultWsUrl, httpBaseFromWsUrl, sanitizeGatewayWsUrl, storeGatewayWsUrl, storeJustIssuedDeveloperKey } from "@/lib/gateway";

// Keep edits local. An incomplete endpoint must never receive a request.
export function GatewayField({ value }: { value: string }) {
  const t = useT();
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState("");
  const { confirm, confirmDialog } = useConfirmDialog();

  async function apply() {
    const url = URL.canParse(draft.trim()) ? new URL(draft.trim()) : null;
    if (!url || !["wss:", "ws:"].includes(url.protocol) || url.username || url.password || url.hash) {
      setError("Enter a WebSocket URL without credentials or a fragment.");
      return;
    }
    if (window.location.protocol === "https:" && url.protocol !== "wss:") {
      setError("Use a wss:// address with this HTTPS console.");
      return;
    }
    const endpoint = sanitizeGatewayWsUrl(url.toString());
    const switching = httpBaseFromWsUrl(value) !== httpBaseFromWsUrl(endpoint);
    const accepted = await confirm({
      title: switching ? "Switch gateways?" : "Apply WebSocket URL?",
      body: switching
        ? t("You’ll need to sign in at {0}. Unsaved changes will be lost.", url.host)
        : "The console will reload and any unsaved changes will be lost.",
      confirmLabel: switching ? "Switch gateway" : "Apply and reload",
      tone: "default",
    });
    if (!accepted) return;
    if (switching) {
      storeJustIssuedDeveloperKey(null);
      clearGatewayAuthToken();
    }
    storeGatewayWsUrl(endpoint);
    window.location.reload();
  }

  return <form className="grid min-w-0 gap-2" onSubmit={(event) => { event.preventDefault(); void apply(); }}>
    <label htmlFor="gateway-address" className="text-[13px] font-medium">{t("WebSocket URL")}</label>
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <Input id="gateway-address" type="url" required start={<Globe />} value={draft} className="min-w-28 flex-1"
        onValueChange={(next) => { setError(""); setDraft(next); }} autoCapitalize="none" autoComplete="off" spellCheck={false} />
      <Button size="icon" variant="ghost" aria-label={t("Reset to default URL")} title={t("Reset to default URL")}
        onClick={() => { setError(""); setDraft(sanitizeGatewayWsUrl(defaultWsUrl())); }}><RotateCcw /></Button>
      <Button variant="secondary" type="submit" disabled={!draft.trim() || draft.trim() === value}>{t("Apply")}</Button>
    </div>
    {error && <p role="alert" className="text-sm text-destructive">{t(error)}</p>}
    {confirmDialog}
  </form>;
}
