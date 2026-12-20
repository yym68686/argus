"use client";

import { useEffect, useRef, useState, type Key, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronDown, Filter, Search } from "lucide-react";
import { useLocale, useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { EmptyState, Skeleton } from "@/components/console-primitives";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Button, Input } from "./controls";

type SortValue = string | number | null | undefined;

export interface Column<Row> {
  key: string;
  label: string;
  value?: (row: Row) => SortValue;
  render: (row: Row) => ReactNode;
  numeric?: boolean;
  className?: string;
  // Secondary data must also be available in the row's details.
  secondary?: boolean;
}

export function compareValues(a: SortValue, b: SortValue, direction: "asc" | "desc", collator: Intl.Collator) {
  if (a == null || a === "") return b == null || b === "" ? 0 : 1;
  if (b == null || b === "") return -1;
  const diff = typeof a === "number" && typeof b === "number" ? a - b : collator.compare(String(a), String(b));
  return direction === "asc" ? diff : -diff;
}

export function DataTable<Row>({ label, rows, columns, rowKey, loading, empty, className, skeletonCount = 4 }: {
  label: string;
  rows: Row[];
  columns: Column<Row>[];
  rowKey: (item: Row, index: number) => Key;
  loading?: boolean;
  empty?: ReactNode;
  className?: string;
  skeletonCount?: number;
}) {
  const t = useT();
  const locale = useLocale();
  const [sort, setSort] = useState<{ key: string; direction: "asc" | "desc" }>();
  const sortedBy = columns.find((column) => column.key === sort?.key)?.value;
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
  const sorted = sort && sortedBy ? [...rows].sort((a, b) =>
    compareValues(sortedBy(a), sortedBy(b), sort.direction, collator)) : rows;
  const cell = (col: Column<Row>) => cn(
    col.numeric && "text-right tabular-nums", col.secondary && "hidden @2xl:table-cell", col.className,
  );
  const skeleton = loading && !rows.length;
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const area = scrollRef.current;
    if (!area) return;
    const observer = new ResizeObserver(() => {
      area.tabIndex = area.scrollHeight > area.clientHeight || area.scrollWidth > area.clientWidth ? 0 : -1;
    });
    observer.observe(area);
    if (area.firstElementChild) observer.observe(area.firstElementChild);
    return () => observer.disconnect();
  }, []);

  return <div className="@container min-w-0">
    <div ref={scrollRef} role="region" aria-label={t(label)} aria-busy={!!loading}
      className={cn("table-scroll min-w-0 overflow-auto overscroll-x-contain rounded-xl", className)}>
      <table className="app-table">
        <caption className="sr-only">{t(label)}</caption>
        <thead className="sticky top-0 z-10 bg-background">
          <tr>{columns.map((col) => {
            const order = col.key === sort?.key ? sort.direction : null;
            const Icon = order === "asc" ? ArrowUp : order === "desc" ? ArrowDown : ArrowUpDown;
            return <th key={col.key} scope="col" className={cell(col)}
              aria-sort={order ? (order === "asc" ? "ascending" : "descending") : undefined}>
              {col.value ? <button type="button"
                aria-label={t("Sort by {0}", t(col.label))}
                className={cn("-mx-1 -my-2 inline-flex min-h-9 items-center gap-1 rounded px-1 hover:text-foreground", order && "text-highlight")}
                onClick={() => setSort({ key: col.key, direction: order === "asc" || (!order && col.numeric) ? "desc" : "asc" })}>
                {t(col.label)}<Icon aria-hidden className={cn("size-3.5", !order && "sort-hint")} />
              </button> : t(col.label)}
            </th>;
          })}</tr>
        </thead>
        <tbody>
          {skeleton ? Array.from({ length: skeletonCount }, (_, i) => (
            <tr key={i} aria-hidden>{columns.map((col, j) => <td key={col.key} className={cell(col)}>
              <Skeleton className={cn("h-4 w-24", j === 0 && "w-36", col.numeric && "ml-auto w-14", col.key === "status" && "h-6 w-20", col.key === "actions" && "ml-auto h-8 w-16")} />
            </td>)}</tr>
          )) : sorted.map((row, i) => (
            <tr key={rowKey(row, i)}>{columns.map((col) => <td key={col.key} className={cell(col)}>{col.render(row)}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
    {!loading && !rows.length && (empty ?? <EmptyState title={t("No matching results")} />)}
    {skeleton && <span role="status" className="sr-only">{t("Loading {0}", t(label))}</span>}
  </div>;
}

export function DirectoryTools({ label, query, onQuery, clearLabel, children, matched, total, loading }: {
  label: string;
  query: string;
  onQuery: (next: string) => void;
  clearLabel?: string;
  children?: ReactNode;
  matched?: number;
  total?: number;
  loading?: boolean;
}) {
  const t = useT();
  return <div className="mb-4 flex min-w-0 flex-wrap items-center gap-2">
    <Input type="search" className="min-w-0 grow basis-60 @2xl:max-w-sm" aria-label={t(label)} start={<Search />}
      placeholder={t(label)} value={query} onValueChange={onQuery} clearLabel={t(clearLabel || "Clear search")} />
    {children}
    {loading ? <Skeleton className="ml-auto h-4 w-14" /> : total != null && <span role="status" className="ml-auto text-xs whitespace-nowrap text-muted-foreground tabular-nums">
      {matched != null && total !== matched ? t("{0} of {1}", matched, total) : t(total === 1 ? "1 result" : "{0} results", total)}
    </span>}
  </div>;
}

export function FilterMenu({ label, value, options, onChange, compact }: {
  compact?: boolean; label: string; value: string; options: { value: string; label: string }[]; onChange: (value: string) => void;
}) {
  const t = useT();
  const text = options.find((option) => option.value === value)?.label ?? options[0]?.label ?? label;
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button variant="secondary" aria-label={t(label) + " · " + t(text)} className={cn(value && "border-primary/50 text-highlight", compact && "max-sm:px-2")}>
        {compact && <Filter className="sm:hidden" />}<span className={cn("truncate", compact && "hidden sm:inline")}>{t(text)}</span><ChevronDown className={cn(compact && "hidden sm:block")} />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" className="app-menu max-h-72 overflow-auto">
      <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
        {options.map((option) => <DropdownMenuRadioItem value={option.value} key={option.value}>{t(option.label)}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>;
}

export function Summary({ items, loading, unavailable }: {
  items: { label: string; value: ReactNode; icon?: ReactNode }[];
  loading?: boolean;
  unavailable?: boolean;
}) {
  const t = useT();
  return <dl aria-busy={!!loading} className="summary-strip panel">
    {items.map(({ label, value, icon }) => <div key={label}>
      <dt>{icon}{t(label)}</dt>
      <dd>{loading ? <Skeleton className="h-6 w-12" /> : unavailable ? "—" : value}</dd>
    </div>)}
  </dl>;
}
