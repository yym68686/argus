"use client";

import { LogOut } from "lucide-react";

import { useAuth } from "@/components/admin-gate";
import { Button } from "@/components/argus-ui/controls";
import { ThemeButton } from "@/components/argus-ui/theme-button";

export function ConsoleSidebarAccount({ showTheme = true }: { showTheme?: boolean }) {
  const { user, logout } = useAuth();
  if (!user) return null;
  const label = user.email || user.username || `User ${user.userId}`;

  return (
    <div className="flex items-center gap-2 border-t border-black/10 p-3 dark:border-white/10">
      <span className="text-xs font-semibold" aria-hidden="true">{label.slice(0, 1).toUpperCase()}</span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium" title={label}>{label}</div>
        <div className="text-xs text-neutral-600 dark:text-neutral-400">{user.isAdmin ? "Administrator" : "Workspace member"}</div>
      </div>
      {showTheme ? <ThemeButton /> : null}
      <Button variant="ghost" className="w-10 px-0!" onClick={() => void logout()} aria-label="Sign out" title="Sign out">
        <LogOut aria-hidden="true" />
      </Button>
    </div>
  );
}
