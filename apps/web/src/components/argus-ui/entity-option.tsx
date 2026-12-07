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
    <li className={cn("grid min-w-0 gap-2 border-b border-black/10 py-3 dark:border-white/10", selected && "border-l-2 border-blue-600 pl-3 dark:border-blue-400")}>
      <Button onClick={onSelect} aria-pressed={selected} variant={selected ? "secondary" : "ghost"}
        className="w-full justify-start! px-0!" title={title}>
        <span className="truncate">{title}</span>
      </Button>
      {detail ? <p className="break-all font-mono text-xs text-neutral-600 dark:text-neutral-400" title={detail}>{detail}</p> : null}
      {children ? <div className="grid gap-2">{children}</div> : null}
    </li>
  );
}
