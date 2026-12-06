import type { ReactNode } from "react";
import Link from "next/link";

import { ConsoleSidebarAccount } from "@/components/console-sidebar-account";
import { ConsoleNav, MobileConsoleNav } from "@/components/console-nav";
import { Brand } from "@/components/argus-ui/brand";
import { ThemeButton } from "@/components/argus-ui/theme-button";
import { cn } from "@/lib/utils";

interface ConsoleFrameProps {
  header?: ReactNode;
  contextRail?: ReactNode;
  children: ReactNode;
  bodyClassName?: string;
  pageClassName?: string;
}

interface ConsoleShellProps {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  children: ReactNode;
}

const pageCopy: Record<string, [string, string]> = {
  Dashboard: ["Overview", "Review account status, capacity, and recent gateway activity."],
  "API Keys": ["Credentials", "Manage Argus API keys and configure model providers."],
  Sessions: ["Runtime sessions", "Review sessions and manage runtime access."],
  "All Sessions": ["Administration", "Review sessions and their owners across the gateway."],
  Devices: ["Device access", "Connect a device to Argus and check its status."],
  Agents: ["Agent configuration", "Manage your agents, their default models, and connection details."],
  Usage: ["Administration", "Explore token usage and recent calls across accounts."],
  Users: ["Administration", "Inspect users and manage their agents, channels, and limits."],
  Settings: ["Administration", "Configure gateway integrations and check service readiness."],
  Nodes: ["Administration", "Inspect connected nodes and their current status."],
};

export function ConsoleFrame({ header, contextRail, children, bodyClassName, pageClassName }: ConsoleFrameProps) {
  return (
    <div className="grid min-h-dvh lg:h-dvh lg:grid-cols-[232px_minmax(0,1fr)]">
      <aside className="min-h-0 flex-col overflow-hidden border-r border-black/10 bg-black/5 dark:border-white/10 dark:bg-white/5 hidden lg:flex">
        <Link href="/dashboard" prefetch={false} className="inline-flex items-center p-4"><Brand /></Link>
        <ConsoleNav />
        <ConsoleSidebarAccount />
      </aside>
      <div className="min-h-0 min-w-0">
        <div className="sticky top-0 z-20 flex items-center justify-between gap-2 border-b border-black/10 bg-white px-3 dark:border-white/10 dark:bg-neutral-900 lg:hidden">
          <Link href="/dashboard" prefetch={false} className="inline-flex items-center p-4"><Brand /></Link>
          <div className="flex items-center gap-2">
            <ThemeButton />
            <MobileConsoleNav />
          </div>
        </div>
        <div className={cn("grid min-h-0 min-w-0 lg:h-full", contextRail && "xl:grid-cols-[280px_minmax(0,1fr)]")}>
          {contextRail ? <aside className="min-h-0 min-w-0 overflow-hidden border-b border-black/10 bg-black/5 dark:border-white/10 dark:bg-white/5 xl:border-r xl:border-b-0" aria-label="Workbench history">{contextRail}</aside> : null}
          <main id="argus-main" tabIndex={-1} className={cn("grid min-h-0 grid-rows-[auto_minmax(0,1fr)] min-w-0", pageClassName)}>
            {header ? <header className="border-b border-black/10 dark:border-white/10">{header}</header> : null}
            <div className={cn("min-h-0 min-w-0", bodyClassName ?? "min-h-0 w-full min-w-0 overflow-auto p-3 sm:p-4")}>{children}</div>
          </main>
        </div>
      </div>
    </div>
  );
}

export function ConsoleShell({ title, subtitle, actions, children }: ConsoleShellProps) {
  const [category, copy] = pageCopy[title] ?? ["Control plane", ""];
  return (
    <ConsoleFrame
      header={
        <div className="flex flex-wrap items-end justify-between gap-3 p-4">
          <div className="min-w-0">
            <p className="mb-1 text-xs font-medium text-neutral-600 dark:text-neutral-400">{category}</p>
            <h1 className="text-2xl font-semibold">{title}</h1>
            {subtitle || copy ? <p className="mt-1 max-w-prose text-sm text-neutral-600 dark:text-neutral-400">{subtitle || copy}</p> : null}
          </div>
          {actions ? <div className="min-w-0 max-w-full">{actions}</div> : null}
        </div>
      }
    >
      {children}
    </ConsoleFrame>
  );
}
