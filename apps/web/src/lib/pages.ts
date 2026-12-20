import {
  AreaChart, Bot, Cpu, KeyRound, Laptop, LayoutGrid, Server, Settings2, SquareTerminal, Users, type LucideIcon,
} from "lucide-react";

type NavItem = { href: string; label: string; icon: LucideIcon };
export const workspace: NavItem[] = [
  { href: "/dashboard", label: "Dashboard", icon: LayoutGrid },
  { href: "/agents", label: "Agents", icon: Bot },
  { href: "/my-sessions", label: "My sessions", icon: Server },
  { href: "/devices", label: "Devices", icon: Laptop },
  { href: "/api-keys", label: "API keys", icon: KeyRound },
];
export const administration: NavItem[] = [
  { href: "/workbench", label: "Workbench", icon: SquareTerminal },
  { href: "/usage", label: "Usage", icon: AreaChart },
  { href: "/session-fleet", label: "All sessions", icon: Server },
  { href: "/users", label: "Users", icon: Users },
  { href: "/nodes", label: "Nodes", icon: Cpu },
  { href: "/settings", label: "Settings", icon: Settings2 },
];

export const pages = [...workspace, ...administration];
