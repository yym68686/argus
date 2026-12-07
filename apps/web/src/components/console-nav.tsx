"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Activity, Bot, Gauge, KeyRound, Laptop, LayoutDashboard, Menu,
  Server, Settings2, Terminal, Users2, type LucideIcon,
} from "lucide-react";

import { useAuth } from "@/components/admin-gate";
import { Button } from "@/components/argus-ui/controls";
import {
  GlassDialog, GlassDialogClose, GlassDialogContent, GlassDialogTitle, GlassDialogTrigger,
} from "@/components/liquid-glass/glass-dialog";
import { ConsoleAccount } from "@/components/console-account";

type NavItem = { href: string; label: string; icon: LucideIcon };
const workspace: NavItem[] = [
  { href: "/dashboard", label: "Dashboard", icon: LayoutDashboard },
  { href: "/agents", label: "Agents", icon: Bot },
  { href: "/my-sessions", label: "My sessions", icon: Server },
  { href: "/devices", label: "Devices", icon: Laptop },
  { href: "/api-keys", label: "API keys", icon: KeyRound },
];
const administration: NavItem[] = [
  { href: "/workbench", label: "Workbench", icon: Terminal },
  { href: "/usage", label: "Usage", icon: Gauge },
  { href: "/session-fleet", label: "All sessions", icon: Server },
  { href: "/users", label: "Users", icon: Users2 },
  { href: "/nodes", label: "Nodes", icon: Activity },
  { href: "/settings", label: "Settings", icon: Settings2 },
];

export function ConsoleNav({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname();
  const { user } = useAuth();
  const groups = user?.isAdmin
    ? [{ label: "Workspace", items: workspace }, { label: "Administration", items: administration }]
    : [{ label: "Workspace", items: workspace }];

  return (
    <nav className="grid gap-4" aria-label="Console">
      {groups.map(({ label, items }) => (
        <div key={label} className="grid gap-2 [&>ul]:grid [&>ul]:gap-2">
          <p className="px-2 text-xs font-medium text-neutral-600 dark:text-neutral-400">{label}</p>
          <ul>
            {items.map(({ href, label, icon: Icon }) => {
              const active = pathname === href;
              return (
                <li key={href}>
                  <Link
                    href={href}
                    prefetch={false}
                    aria-current={active ? "page" : undefined}
                    onClick={onNavigate}
                    className="flex min-h-8 items-center gap-2 border-l-2 border-transparent px-2 py-1.5 text-sm font-medium hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#3291ff] aria-[current=page]:border-blue-600 aria-[current=page]:font-semibold aria-[current=page]:text-blue-700 dark:aria-[current=page]:border-blue-400 dark:aria-[current=page]:text-blue-300"
                  >
                    <Icon className="size-4 shrink-0" aria-hidden="true" />
                    {label}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}

export function MobileConsoleNavigation() {
  const [open, setOpen] = useState(false);
  return (
    <GlassDialog open={open} onOpenChange={setOpen}>
      <GlassDialogTrigger asChild>
        <Button variant="secondary" aria-label="Open navigation">
          <Menu aria-hidden="true" />
          Navigation
        </Button>
      </GlassDialogTrigger>
      <GlassDialogContent className="max-h-[calc(100dvh-2rem)]">
        <GlassDialogTitle>Navigation</GlassDialogTitle>
        <GlassDialogClose className="self-start">Close</GlassDialogClose>
        <div className="grid min-h-0 gap-4 overflow-y-auto p-1">
          <ConsoleNav onNavigate={() => setOpen(false)} />
          <ConsoleAccount />
        </div>
      </GlassDialogContent>
    </GlassDialog>
  );
}
