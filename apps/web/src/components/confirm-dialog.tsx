"use client";

import * as React from "react";
import { AlertTriangle } from "lucide-react";

import { Button } from "@/components/argus-ui/controls";
import {
  GlassDialog,
  GlassDialogClose,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogFooter,
  GlassDialogIcon,
  GlassDialogTitle,
} from "@/components/liquid-glass/glass-dialog";

export interface ConfirmOptions {
  title: string;
  body?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "default" | "destructive";
}

export function useConfirmDialog() {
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
  const dialog = options ? (
    <GlassDialogContent initialFocus={() => cancel.current!} finalFocus={() => opener.current?.isConnected ? opener.current : null}>
      {alert ? <GlassDialogIcon><AlertTriangle aria-hidden="true" /></GlassDialogIcon> : null}
      <GlassDialogTitle>{options.title}</GlassDialogTitle>
      {options.body ? <GlassDialogDescription>{options.body}</GlassDialogDescription> : null}
      <GlassDialogFooter stack className="flex-col!">
        <GlassDialogClose ref={cancel}>{options.cancelLabel ?? "Cancel"}</GlassDialogClose>
        <Button variant={alert ? "destructive" : "default"} onClick={() => close(true)}>
          {options.confirmLabel ?? "Confirm"}
        </Button>
      </GlassDialogFooter>
    </GlassDialogContent>
  ) : null;
  const props = {
    open: state.open,
    onOpenChange: (open: boolean) => { if (!open) close(false); },
  };

  return {
    confirm,
    confirmDialog: alert
      ? <GlassDialog alert {...props}>{dialog}</GlassDialog>
      : <GlassDialog {...props}>{dialog}</GlassDialog>,
  };
}
