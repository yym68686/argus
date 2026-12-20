"use client";

import { useT } from "@/lib/i18n";
import * as React from "react";
import { AlertTriangle } from "lucide-react";

import { Button } from "@/components/argus-ui/controls";
import * as AlertDialog from "@radix-ui/react-alert-dialog";

export interface ConfirmOptions {
  title: string;
  body?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "default" | "destructive";
}

export function useConfirmDialog() {
  const t = useT();
  const [state, setState] = React.useState<{ open: boolean; options: ConfirmOptions | null }>({
    open: false,
    options: null,
  });
  const resolver = React.useRef<((confirmed: boolean) => void) | null>(null);
  const cancel = React.useRef<HTMLButtonElement>(null);
  const opener = React.useRef<HTMLElement | null>(null);

  const close = React.useCallback((confirmed: boolean) => {
    const resolve = resolver.current;
    resolver.current = null;
    resolve?.(confirmed);
    setState((current) => ({ ...current, open: false }));
  }, []);

  const confirm = React.useCallback((options: ConfirmOptions, trigger?: HTMLElement) => {
    return new Promise<boolean>((resolve) => {
      // A second activation must never dismiss or confirm a pending request.
      if (resolver.current) {
        resolve(false);
        return;
      }
      opener.current = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      resolver.current = resolve;
      setState({ open: true, options });
    });
  }, []);

  React.useEffect(() => () => {
    resolver.current?.(false);
    resolver.current = null;
  }, []);

  const options = state.options;
  const alert = options?.tone !== "default";
  return {
    confirm,
    confirmDialog: (
      <AlertDialog.Root open={state.open} onOpenChange={(open) => { if (!open) close(false); }}>
        {options && <AlertDialog.Portal>
          <AlertDialog.Overlay data-slot="dialog-overlay" className="fixed inset-0 z-50" />
          <AlertDialog.Content data-slot="alert-dialog-content"
            className="fixed top-1/2 left-1/2 z-50 grid max-h-[calc(100dvh-2rem)] w-[min(27rem,calc(100%-2rem))] -translate-x-1/2 -translate-y-1/2 gap-3 overflow-y-auto rounded-2xl border bg-background p-6 shadow-2xl"
            onOpenAutoFocus={(event) => { event.preventDefault(); cancel.current?.focus(); }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
            }}>
            {alert && <span className="icon-box border-destructive/15 bg-destructive/10 text-destructive"><AlertTriangle aria-hidden="true" /></span>}
            <AlertDialog.Title className="text-lg font-semibold tracking-tight">{t(options.title)}</AlertDialog.Title>
            <AlertDialog.Description className="leading-relaxed text-muted-foreground">{t(options.body || "Confirm this action to continue.")}</AlertDialog.Description>
            <div className="mt-3 flex flex-wrap justify-end gap-2">
              <AlertDialog.Cancel asChild><Button variant="secondary" ref={cancel}>{t(options.cancelLabel ?? "Cancel")}</Button></AlertDialog.Cancel>
              <Button variant={alert ? "destructive" : "default"} onClick={() => close(true)}>
                {t(options.confirmLabel ?? "Confirm")}
              </Button>
            </div>
          </AlertDialog.Content>
        </AlertDialog.Portal>}
      </AlertDialog.Root>
    ),
  };
}
