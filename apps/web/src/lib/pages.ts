import {
  AreaChart, KeyRound, LayoutGrid, Server, Settings2, SquareTerminal, Users, type LucideIcon,
} from "lucide-react";

type NavItem = { href: string; label: string; icon: LucideIcon };
export const workspace: NavItem[] = [
  { href: "/dashboard", label: "Dashboard", icon: LayoutGrid },
  { href: "/workbench", label: "Workbench", icon: SquareTerminal },
  { href: "/my-sessions", label: "My sessions", icon: Server },
  { href: "/api-keys", label: "API settings", icon: KeyRound },
];
export const administration: NavItem[] = [
  { href: "/usage", label: "Platform overview", icon: AreaChart },
  { href: "/session-fleet", label: "All sessions", icon: Server },
  { href: "/users", label: "Users", icon: Users },
  { href: "/settings", label: "Settings", icon: Settings2 },
];

export const pages = [...workspace, ...administration];
