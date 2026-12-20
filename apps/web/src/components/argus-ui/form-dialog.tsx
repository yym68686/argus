"use client";

import { useT } from "@/lib/i18n";
import { useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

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
  const t = useT();
  const opener = useRef<HTMLElement | null>(null);
  const close = useRef<HTMLButtonElement>(null);

  return (
    <Dialog open={open} onOpenChange={(next) => { if (next || !busy) onOpenChange(next); }}>
      <DialogContent showCloseButton={false} aria-describedby={undefined}
        className={cn("grid max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden p-0", wide && "sm:max-w-3xl")}
        onOpenAutoFocus={(event) => {
          opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          event.preventDefault();
          const field = !wide && close.current?.closest('[role="dialog"]')?.querySelector<HTMLElement>("input:not(:disabled),textarea:not(:disabled)");
          (field || close.current)?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const target = finalFocus?.() ?? opener.current;
          if (target?.isConnected) target.focus({ preventScroll: true });
        }}>
        <div className="flex min-w-0 items-center justify-between gap-3 border-b px-5 py-4 sm:px-6">
          <DialogTitle className="min-w-0 wrap-anywhere leading-snug tracking-tight">{title}</DialogTitle>
          <DialogClose ref={close} className="action-icon -mr-1" aria-label={t("Close")} disabled={busy}><X /></DialogClose>
        </div>
        <div className="dialog-body @container min-h-0 min-w-0 overflow-y-auto overscroll-contain p-5 sm:p-6">{children}</div>
      </DialogContent>
    </Dialog>
  );
}
