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
        <div className="flex items-center justify-between gap-3">
          <GlassDialogTitle>{title}</GlassDialogTitle>
          <GlassDialogClose disabled={busy}>Close</GlassDialogClose>
        </div>
        <div className="min-h-0 overflow-y-auto p-1 pb-3">{children}</div>
      </GlassDialogContent>
    </GlassDialog>
  );
}
