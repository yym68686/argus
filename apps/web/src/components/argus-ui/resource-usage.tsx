"use client";

import type { ResourceReadings } from "@/lib/admin";
import { Fact } from "@/components/console-primitives";
import { formatInt } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import type { Column } from "./directory";

type Row = ResourceReadings & { sessionCount?: number | null };
const metrics = [
  { key: "diskBytes", label: "Disk" },
  { key: "cpuMillicores", label: "CPU" },
  { key: "memoryBytes", label: "Memory" },
] as const;

export function measurement(row: Row, key: typeof metrics[number]["key"], locale: string) {
  const value = row.resourceUsage?.[key];
  if (value == null || !Number.isFinite(value) || value < 0) return "—";
  if (key === "cpuMillicores") return `${formatInt(value)} mCPU`;
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let size = value, unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return `${size.toLocaleString(locale, { maximumFractionDigits: 1 })} ${units[unit]}`;
}

function usageText(row: Row, key: typeof metrics[number]["key"], locale: string) {
  const value = measurement(row, key, locale);
  const samples = row.resourceSamples?.[key];
  return samples != null && row.sessionCount ? `${value} (${samples}/${row.sessionCount})` : value;
}

export function useResourceColumns<T extends Row>(): Column<T>[] {
  const t = useT();
  const locale = useLocale();
  return metrics.map(({ key, label }) => ({
    key, label, numeric: true, className: "hidden whitespace-nowrap @4xl:table-cell",
    value: (row) => row.resourceUsage?.[key],
    render: (row) => {
      const text = usageText(row, key, locale);
      const count = row.resourceSamples?.[key];
      if (count != null && row.sessionCount)
        return <span title={t("Measured {0} of {1} sessions", count, row.sessionCount)}>{text}</span>;
      return text === "—" ? <span className="text-muted-foreground" title={t("No measurement")}>—</span> : text;
    },
  }));
}

export function CompactResources({ row }: { row: Row }) {
  const t = useT();
  const locale = useLocale();
  return <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs tabular-nums @4xl:hidden">
    {metrics.map(({ key, label }) => <span key={key} className="whitespace-nowrap">
      <span className="text-muted-foreground">{t(label)}</span> {usageText(row, key, locale)}
    </span>)}
  </div>;
}

export function ResourceFacts({ row }: { row: Row }) {
  const locale = useLocale();
  return <>{metrics.map(({ key, label }) => (
    <Fact key={key} label={label} value={usageText(row, key, locale)} />
  ))}</>;
}

export function ResourceNote({ row }: { row: Row }) {
  const t = useT();
  return <p className="text-xs text-muted-foreground">
    {t("Disk shows workspace storage used. 1,000 mCPU equals one core.")}
    {row.resourceSamples && Object.keys(row.resourceSamples).length > 0 &&
      " " + t("Partial totals show measured sessions out of all sessions in parentheses.")}
  </p>;
}
