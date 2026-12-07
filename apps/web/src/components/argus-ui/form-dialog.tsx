"use client";

import type { ReactNode } from "react";
import { GlassDialog, GlassDialogClose, GlassDialogContent, GlassDialogTitle } from "@/components/liquid-glass/glass-dialog";

export function FormDialog({
  title, open, onOpenChange, busy, children,
}: {
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  busy?: boolean;
  children: ReactNode;
}) {
  return (
    <GlassDialog open={open} onOpenChange={onOpenChange} dismissible={!busy}>
      <GlassDialogContent className="max-h-[calc(100dvh-2rem)]">
        <GlassDialogTitle>{title}</GlassDialogTitle>
        <GlassDialogClose className="self-start" disabled={busy}>Close</GlassDialogClose>
        <div className="min-h-0 overflow-y-auto p-1 pb-3">{children}</div>
      </GlassDialogContent>
    </GlassDialog>
  );
}
