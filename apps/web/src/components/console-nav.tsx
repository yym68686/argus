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
import { ConsoleSidebarAccount } from "@/components/console-sidebar-account";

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
    <nav className="min-h-0 flex-1 space-y-4 overflow-auto p-3" aria-label="Console">
      {groups.map(({ label, items }) => (
        <div key={label} className="grid gap-2 [&>p]:text-xs [&>ul]:grid [&>ul]:gap-2">
          <p>{label}</p>
          <ul>
            {items.map(({ href, label, icon: Icon }) => {
              const active = pathname === href;
              return (
                <li key={href}>
                  <Button asChild variant={active ? "secondary" : "ghost"} className="w-full justify-start! px-3!">
                    <Link href={href} prefetch={false} aria-current={active ? "page" : undefined} onClick={onNavigate}>
                      <Icon aria-hidden="true" />
                      {label}
                    </Link>
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}

export function MobileConsoleNav() {
  const [open, setOpen] = useState(false);
  return (
    <GlassDialog open={open} onOpenChange={setOpen}>
      <GlassDialogTrigger asChild>
        <Button variant="secondary" className="w-10 px-0!" aria-label="Open navigation">
          <Menu aria-hidden="true" />
        </Button>
      </GlassDialogTrigger>
      <GlassDialogContent className="max-h-[calc(100dvh-2rem)]">
        <div className="flex items-center justify-between gap-3">
          <GlassDialogTitle>Navigation</GlassDialogTitle>
          <GlassDialogClose>Close</GlassDialogClose>
        </div>
        <div className="min-h-0 overflow-y-auto">
          <ConsoleNav onNavigate={() => setOpen(false)} />
          <ConsoleSidebarAccount showTheme={false} />
        </div>
      </GlassDialogContent>
    </GlassDialog>
  );
}
