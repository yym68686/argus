"use client";

import { LogOut } from "lucide-react";

import { useAuth } from "@/components/admin-gate";
import { Button } from "@/components/argus-ui/controls";
import { ThemeButton } from "@/components/argus-ui/theme-button";

export function ConsoleAccount() {
  const { user, logout } = useAuth();
  if (!user) return null;
  const label = user.email || user.username || `User ${user.userId}`;

  return (
    <div className="grid justify-items-start gap-3 border-t border-black/10 pt-3 dark:border-white/10">
      <div className="max-w-full min-w-0">
        <div className="truncate text-sm font-medium" title={label}>{label}</div>
        <div className="text-xs text-neutral-600 dark:text-neutral-400">{user.isAdmin ? "Administrator" : "Workspace member"}</div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <ThemeButton />
        <Button variant="ghost" onClick={() => void logout()}>
          <LogOut aria-hidden="true" />
          Sign out
        </Button>
      </div>
    </div>
  );
}
