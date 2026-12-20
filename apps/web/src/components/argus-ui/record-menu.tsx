"use client";

import { useRef, type ReactNode } from "react";
import { Ellipsis, Info, Trash2 } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

type RecordAction = (trigger: HTMLButtonElement | null) => void;

export function RecordMenu({
  label, onView, deletion,
}: {
  label: string;
  onView: RecordAction;
  deletion?: { label: string; disabled: boolean; onSelect: RecordAction };
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const openingDialog = useRef(false);
  const select = (action: RecordAction) => {
    openingDialog.current = true;
    action(trigger.current);
  };
  return (
    <DropdownMenu onOpenChange={(open) => { if (open) openingDialog.current = false; }}>
      <DropdownMenuTrigger ref={trigger} aria-label={`Actions for ${label}`} className="action-icon size-8 data-[state=open]:bg-accent">
        <Ellipsis aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="app-menu" align="end" collisionPadding={8}
        onCloseAutoFocus={(event) => { if (openingDialog.current) event.preventDefault(); }}>
        <DropdownMenuItem aria-haspopup="dialog" onSelect={() => select(onView)}>
          <Info aria-hidden="true" /> View details
        </DropdownMenuItem>
        {deletion && <>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" disabled={deletion.disabled} onSelect={() => select(deletion.onSelect)}>
            <Trash2 aria-hidden="true" /> {deletion.label}
          </DropdownMenuItem>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function RecordRow({
  label, id, onView, children, icon,
}: {
  label: string;
  id: string;
  onView: RecordAction;
  children?: ReactNode;
  icon?: ReactNode;
}) {
  return (
    <li className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 py-3 first:pt-0 last:pb-0">
      <div className="flex min-w-0 items-start gap-3">
        {icon && <span className="icon-box">{icon}</span>}
        <div className="min-w-0">
          <button type="button" className="text-left font-semibold wrap-anywhere hover:text-highlight" aria-haspopup="dialog" onClick={(event) => onView(event.currentTarget)}>{label}</button>
          {id !== label && <p className="mt-0.5 font-mono text-xs wrap-anywhere text-muted-foreground">{id}</p>}
          {children && <div className="mt-2 flex flex-wrap gap-1.5">{children}</div>}
        </div>
      </div>
      <RecordMenu label={label} onView={onView} />
    </li>
  );
}
