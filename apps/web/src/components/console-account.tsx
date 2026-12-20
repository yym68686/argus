"use client";

import { useT } from "@/lib/i18n";
import { LogOut } from "lucide-react";
import { useAuth } from "@/components/admin-gate";
import { Button } from "@/components/argus-ui/controls";
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

export function ConsoleAccount({ compact }: { compact?: boolean }) {
  const t = useT();
  const { user, logout } = useAuth();
  if (!user) return null;
  const label = user.email || user.username || `User ${user.userId}`;
  const identity = (
    <div className="min-w-0">
      <div className="truncate text-sm font-medium" title={label}>{label}</div>
      <div className="text-xs font-normal text-muted-foreground">{user.isAdmin ? t("Administrator") : t("Workspace member")}</div>
    </div>
  );
  const avatar = <span aria-hidden="true" className="inline-grid size-8 shrink-0 place-items-center rounded-full border border-primary/25 bg-primary/10 text-[13px] font-semibold text-highlight before:content-[attr(data-initials)]" data-initials={Array.from(label).slice(0, 2).join("").toUpperCase()} />;
  if (compact) return (
    <DropdownMenu>
      <DropdownMenuTrigger aria-label={t("Account for {0}", label)} className="rounded-full transition-shadow hover:ring-2 hover:ring-primary/50">{avatar}</DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={12} className="app-menu w-60">
        <DropdownMenuLabel>{identity}</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => void logout()}><LogOut aria-hidden />{t("Sign out")}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
  return (
    <div className="flex min-w-0 items-center gap-3 border-t pt-4">
      {avatar}{identity}
      <Button variant="ghost" className="ml-auto" size="icon" aria-label={t("Sign out")} onClick={() => void logout()}><LogOut aria-hidden /></Button>
    </div>
  );
}
