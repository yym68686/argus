import type { ReactNode } from "react";
import Link from "next/link";

import { ConsoleNavigation } from "@/components/console-nav";
import { Brand } from "@/components/argus-ui/brand";

interface ConsoleFrameProps {
  header?: ReactNode;
  history?: ReactNode;
  children: ReactNode;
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

export function ConsoleFrame({ header, history, children }: ConsoleFrameProps) {
  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-5xl flex-col overflow-x-clip px-6">
      <header className="grid justify-items-start gap-3 border-b border-black/10 py-4 dark:border-white/10">
        <Link href="/dashboard" prefetch={false} className="inline-flex w-fit items-center"><Brand /></Link>
        <ConsoleNavigation />
      </header>
      <main id="argus-main" tabIndex={-1} className="grid min-w-0 flex-1 content-start gap-6 py-6">
        {header ? <header className="grid min-w-0 gap-3">{header}</header> : null}
        {history ? <section className="min-w-0 border-y border-black/10 py-4 dark:border-white/10" aria-label="Workbench history">{history}</section> : null}
        {children}
      </main>
    </div>
  );
}

export function ConsoleShell({ title, subtitle, actions, children }: ConsoleShellProps) {
  const [category, copy] = pageCopy[title] ?? ["Control plane", ""];
  return (
    <ConsoleFrame
      header={
        <div className="grid min-w-0 gap-3">
          <div className="min-w-0">
            <p className="mb-1 text-xs font-medium text-neutral-600 dark:text-neutral-400">{category}</p>
            <h1 className="text-2xl font-semibold">{title}</h1>
            {subtitle || copy ? <p className="mt-1 max-w-prose text-sm text-neutral-600 dark:text-neutral-400">{subtitle || copy}</p> : null}
          </div>
          {actions ? <div className="grid min-w-0 gap-2">{actions}</div> : null}
        </div>
      }
    >
      {children}
    </ConsoleFrame>
  );
}
