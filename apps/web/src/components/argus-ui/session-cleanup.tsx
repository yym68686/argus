"use client";

import type { AdminSessionRow } from "@/lib/admin";
import { formatInt } from "@/lib/format";
import { useT } from "@/lib/i18n";

export function SessionCleanup({ sessions, owner }: {
  sessions: AdminSessionRow[];
  owner?: (row: AdminSessionRow) => string;
}) {
  const t = useT();
  const pending = sessions.filter((row) => row.status === "deleting");
  if (!pending.length) return null;
  return (
    <details className="mb-3 rounded-xl border px-3 py-2 text-sm text-muted-foreground">
      <summary className="cursor-pointer font-medium text-foreground">
        {t("Deleting containers ({0})", formatInt(pending.length))}
      </summary>
      <p className="mt-2 text-xs">{t("These sessions are offline while Fugue removes their containers.")}</p>
      <ul className="mt-2 max-h-60 divide-y overflow-y-auto overscroll-contain">
        {pending.map((row) => (
          <li key={row.sessionId || row.containerId} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <div className="min-w-0 break-all">
              <div className="text-foreground">{row.name || row.sessionId}</div>
              <div className="text-xs">{[row.sessionId, owner?.(row)].filter(Boolean).join(" · ")}</div>
            </div>
            <span className="text-xs">{t("Deleting…")}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}
