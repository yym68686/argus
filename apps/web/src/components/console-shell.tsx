"use client";

import { useT } from "@/lib/i18n";
import { useState, type ReactNode } from "react";
import { History, X } from "lucide-react";
import { ConsoleNavigation } from "@/components/console-nav";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Button } from "@/components/argus-ui/controls";
import { cn } from "@/lib/utils";

interface ConsoleFrameProps {
  header?: ReactNode;
  history?: ReactNode;
  wide?: boolean;
  fitViewport?: boolean;
  children: ReactNode;
}

interface ConsoleShellProps extends Omit<ConsoleFrameProps, "history" | "header"> {
  title: string;
  subtitle?: string;
  compactHeader?: boolean;
  actions?: ReactNode;
}

function HistoryPane({ children }: { children: ReactNode }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <aside aria-label={t("History")} className="panel hidden min-h-0 flex-col p-4 lg:flex">
        <h2 className="mb-4 flex items-center gap-2 font-semibold"><History className="size-4 text-highlight" /> {t("History")}</h2>
        {children}
      </aside>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger asChild><Button variant="secondary" size="sm" className="w-fit lg:hidden"><History />{t("History")}</Button></DialogTrigger>
        <DialogContent aria-describedby={undefined} showCloseButton={false}
          className="flex h-[min(38rem,calc(100dvh-2rem))] flex-col p-5">
          <div className="flex items-center justify-between">
            <DialogTitle>{t("History")}</DialogTitle>
            <DialogClose aria-label={t("Close")} className="action-icon"><X /></DialogClose>
          </div>
          <div className="flex min-h-0 flex-1 flex-col" onClick={(event) => {
            if (event.target instanceof Element && event.target.closest("[data-open-chat]")) setOpen(false);
          }}>{children}</div>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function ConsoleFrame({ header, history, wide, fitViewport, children }: ConsoleFrameProps) {
  const fitted = Boolean(fitViewport || history);
  return (
    <div className={cn("grid min-h-dvh min-w-0 grid-rows-[auto_minmax(0,1fr)]", fitted && "h-dvh")}>
      <ConsoleNavigation />
      <main id="argus-main" tabIndex={-1} className={cn(
        "@container mx-auto grid w-full min-w-0 content-start gap-6 px-5 py-7 md:px-8 md:py-9 xl:px-12",
        wide || history ? "max-w-[100rem]" : "max-w-[86rem]",
        fitted && "min-h-0 grid-rows-[auto_minmax(0,1fr)] gap-4 py-4 md:py-6 max-[359px]:px-3 [@media(max-height:560px)]:gap-2 [@media(max-height:560px)]:py-2",
      )}>
        {header && <header className="min-w-0">{header}</header>}
        {history ? (
          <div className="grid min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)] gap-3 lg:grid-cols-[18rem_minmax(0,1fr)] lg:grid-rows-1 lg:gap-5 xl:grid-cols-[20rem_minmax(0,1fr)]">
            <HistoryPane>{history}</HistoryPane>
            <div className="panel flex min-h-0 flex-col overflow-hidden">{children}</div>
          </div>
        ) : children}
      </main>
    </div>
  );
}

export function ConsoleShell({ title, subtitle, actions, compactHeader, fitViewport, wide, children }: ConsoleShellProps) {
  const t = useT();
  return (
    <ConsoleFrame wide={wide} fitViewport={fitViewport} header={
      <div className={cn("flex min-w-0 flex-wrap items-center justify-between gap-4", compactHeader && "gap-y-2")}>
        <div className="min-w-0">
          <h1 className={cn("page-title", compactHeader && "[@media(max-height:560px)]:text-xl")}>{t(title)}</h1>
          {subtitle && <p className="mt-1.5 max-w-prose text-sm text-muted-foreground">{t(subtitle)}</p>}
        </div>
        {actions && <div className="min-w-0 max-w-full">{actions}</div>}
      </div>
    }>{children}</ConsoleFrame>
  );
}
