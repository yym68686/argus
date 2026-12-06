"use client";

import type { ReactNode } from "react";
import { Button } from "@/components/argus-ui/controls";
import { cn } from "@/lib/utils";

export function EntityOption({
  title, detail, selected, onSelect, children,
}: {
  title: string;
  detail?: string;
  selected: boolean;
  onSelect: () => void;
  children?: ReactNode;
}) {
  return (
    <li className={cn("grid min-w-0 gap-2 rounded-xl border border-black/10 dark:border-white/10 bg-neutral-100 dark:bg-neutral-900 p-2", selected && "border-blue-600/60 dark:border-blue-400/60 bg-blue-600/30")}>
      <Button onClick={onSelect} aria-pressed={selected} variant={selected ? "secondary" : "ghost"}
        className="w-full justify-start! px-3!" title={title}>
        <span className="truncate">{title}</span>
      </Button>
      {detail ? <p className="truncate px-2 font-mono text-xs text-neutral-600 dark:text-neutral-400" title={detail}>{detail}</p> : null}
      {children ? <div className="flex flex-wrap gap-2 px-2 pb-1">{children}</div> : null}
    </li>
  );
}
