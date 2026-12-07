"use client";

import { useRef, type ReactNode } from "react";
import { GlassDialog, GlassDialogClose, GlassDialogContent, GlassDialogTitle } from "@/components/liquid-glass/glass-dialog";

export function FormDialog({
  title, open, onOpenChange, busy, wide, finalFocus, children,
}: {
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  busy?: boolean;
  wide?: boolean;
  finalFocus?: () => HTMLElement | null;
  children: ReactNode;
}) {
  const close = useRef<HTMLButtonElement>(null);

  return (
    <GlassDialog open={open} onOpenChange={onOpenChange} dismissible={!busy}>
      <GlassDialogContent
        className={wide ? "w-[min(52rem,calc(100%-2rem))]! motion-reduce:transition-none!" : undefined}
        initialFocus={wide ? () => close.current : undefined}
        finalFocus={finalFocus}
      >
        <div className="flex shrink-0 items-start justify-between gap-3">
          <GlassDialogTitle className="min-w-0 wrap-anywhere pt-2">{title}</GlassDialogTitle>
          <GlassDialogClose ref={close} className="shrink-0" disabled={busy}>Close</GlassDialogClose>
        </div>
        <div className="@container min-h-0 overflow-y-auto overscroll-contain p-1 pb-3">{children}</div>
      </GlassDialogContent>
    </GlassDialog>
  );
}
