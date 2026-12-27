"use client";

import { useT } from "@/lib/i18n";
import { useRef } from "react";
import { Ellipsis, Info, Trash2 } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

type RecordAction = (trigger: HTMLButtonElement | null) => void;

export function RecordMenu({
  label, onView, deletion,
}: {
  label: string;
  onView: RecordAction;
  deletion?: { label: string; disabled: boolean; onSelect: RecordAction };
}) {
  const t = useT();
  const trigger = useRef<HTMLButtonElement>(null);
  const openingDialog = useRef(false);
  const select = (action: RecordAction) => {
    openingDialog.current = true;
    action(trigger.current);
  };
  return (
    <DropdownMenu onOpenChange={(open) => { if (open) openingDialog.current = false; }}>
      <DropdownMenuTrigger ref={trigger} aria-label={t("Actions for {0}", label)} className={`action-icon size-8 data-[state=open]:bg-accent ${deletion ? "" : "view-only-menu"}`}>
        <Ellipsis aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="app-menu" align="end" collisionPadding={8}
        onCloseAutoFocus={(event) => { if (openingDialog.current) event.preventDefault(); }}>
        <DropdownMenuItem aria-haspopup="dialog" onSelect={() => select(onView)}>
          <Info aria-hidden="true" /> {t("View details")}
        </DropdownMenuItem>
        {deletion && <>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" disabled={deletion.disabled} onSelect={() => select(deletion.onSelect)}>
            <Trash2 aria-hidden="true" /> {t(deletion.label)}
          </DropdownMenuItem>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
