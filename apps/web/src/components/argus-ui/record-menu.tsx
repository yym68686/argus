"use client";

import { useRef, type ReactNode } from "react";
import { Ellipsis, Info, Trash2 } from "lucide-react";

import {
  GlassMenu, GlassMenuContent, GlassMenuItem, GlassMenuSeparator, GlassMenuTrigger,
} from "@/components/liquid-glass/glass-menu";

type RecordAction = (trigger: HTMLButtonElement | null) => void;

export function RecordMenu({
  label, onView, deletion,
}: {
  label: string;
  onView: RecordAction;
  deletion?: { label: string; disabled: boolean; onSelect: RecordAction };
}) {
  const trigger = useRef<HTMLButtonElement>(null);

  return (
    <GlassMenu tempo="quick">
      <GlassMenuTrigger ref={trigger} aria-label={`Actions for ${label}`} className="size-8! px-0!">
        <Ellipsis aria-hidden="true" />
      </GlassMenuTrigger>
      <GlassMenuContent align="end">
        <GlassMenuItem aria-haspopup="dialog" onSelect={() => onView(trigger.current)}>
          <Info aria-hidden="true" /> View details
        </GlassMenuItem>
        {deletion ? (
          <>
            <GlassMenuSeparator />
            <GlassMenuItem destructive disabled={deletion.disabled} onSelect={() => deletion.onSelect(trigger.current)}>
              <Trash2 aria-hidden="true" /> {deletion.label}
            </GlassMenuItem>
          </>
        ) : null}
      </GlassMenuContent>
    </GlassMenu>
  );
}

export function RecordRow({
  label, id, onView, children,
}: {
  label: string;
  id: string;
  onView: RecordAction;
  children?: ReactNode;
}) {
  return (
    <li className="flex min-w-0 items-start justify-between gap-3 border-b border-black/10 py-3 dark:border-white/10">
      <div className="min-w-0 space-y-1">
        <p className="wrap-anywhere font-medium">{label}</p>
        {id !== label ? <p className="wrap-anywhere font-mono text-xs text-neutral-600 dark:text-neutral-400">{id}</p> : null}
        {children ? <div className="flex flex-wrap gap-2 pt-1">{children}</div> : null}
      </div>
      <RecordMenu label={label} onView={onView} />
    </li>
  );
}
