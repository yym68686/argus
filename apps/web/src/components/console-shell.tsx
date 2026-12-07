import type { ReactNode } from "react";
import Link from "next/link";

import { ConsoleNav, MobileConsoleNavigation } from "@/components/console-nav";
import { ConsoleAccount } from "@/components/console-account";
import { Brand } from "@/components/argus-ui/brand";
import { ContentSection } from "@/components/console-primitives";

interface ConsoleFrameProps {
  header?: ReactNode;
  history?: ReactNode;
  wide?: boolean;
  fitViewport?: boolean;
  children: ReactNode;
}

interface ConsoleShellProps {
  title: string;
  subtitle?: string;
  compactHeader?: boolean;
  fitViewport?: boolean;
  actions?: ReactNode;
  wide?: boolean;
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
  Settings: ["Administration", "Configure gateway integrations and check service readiness."],
  Nodes: ["Administration", "Inspect connected nodes and their current status."],
};

export function ConsoleFrame({ header, history, wide = false, fitViewport = false, children }: ConsoleFrameProps) {
  return (
    <div className={fitViewport
      ? "grid h-dvh min-w-0 grid-rows-[auto_minmax(0,1fr)] overflow-clip lg:grid-cols-[14rem_minmax(0,1fr)] lg:grid-rows-1"
      : "grid min-h-dvh min-w-0 overflow-x-clip lg:grid-cols-[14rem_minmax(0,1fr)]"}>
      <aside aria-label="Workspace sidebar" className={`sticky top-0 hidden min-w-0 flex-col gap-5 self-start ${fitViewport ? "h-full" : "h-dvh"} border-r border-black/10 bg-neutral-50 p-4 dark:border-white/10 dark:bg-neutral-900 lg:flex`}>
        <Link href="/dashboard" prefetch={false} className="inline-flex w-fit items-center px-2 py-1"><Brand /></Link>
        <div className="min-h-0 flex-1 overflow-y-auto p-1">
          <ConsoleNav />
        </div>
        <ConsoleAccount />
      </aside>
      <header className={`flex min-w-0 items-center justify-between gap-3 border-b border-black/10 px-5 py-3 dark:border-white/10 lg:hidden ${fitViewport ? "[@media(max-height:560px)]:py-1" : ""}`}>
        <Link href="/dashboard" prefetch={false} className="inline-flex items-center"><Brand /></Link>
        <MobileConsoleNavigation />
      </header>
      <main id="argus-main" tabIndex={-1} className={`@container mx-auto w-full min-w-0 px-5 py-6 md:px-8 lg:py-8 ${wide ? "max-w-[100rem]" : "max-w-6xl"} ${fitViewport ? "min-h-0 overflow-clip max-[359px]:px-3 [@media(max-height:560px)]:py-3" : ""}`}>
        <div className={fitViewport
          ? "grid h-full min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)] gap-4 [@media(max-height:560px)]:gap-2"
          : "grid min-w-0 content-start gap-6"}>
          {header ? <header className="min-w-0">{header}</header> : null}
          {history ? <ContentSection title="History">{history}</ContentSection> : null}
          {children}
        </div>
      </main>
    </div>
  );
}

export function ConsoleShell({ title, subtitle, actions, compactHeader, fitViewport, wide, children }: ConsoleShellProps) {
  const [category, copy] = pageCopy[title] ?? ["Control plane", ""];
  return (
    <ConsoleFrame
      wide={wide}
      fitViewport={fitViewport}
      header={
        <div className={`flex min-w-0 flex-wrap justify-between gap-4 ${compactHeader ? "items-center" : "items-end"} ${fitViewport ? "[@media(max-height:560px)]:gap-y-2" : ""}`}>
          <div className="min-w-0">
            {compactHeader ? null : <p className="mb-1 text-xs font-medium text-neutral-600 dark:text-neutral-400">{category}</p>}
            <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
            {subtitle || (!compactHeader && copy) ? <p className="mt-1 max-w-prose text-sm text-neutral-600 dark:text-neutral-400">{subtitle || copy}</p> : null}
          </div>
          {actions ? <div className="min-w-0 max-w-full">{actions}</div> : null}
        </div>
      }
    >
      {children}
    </ConsoleFrame>
  );
}
