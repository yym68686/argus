"use client";

import { useId, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Button } from "@/components/argus-ui/controls";
import { cn } from "@/lib/utils";

export function Disclosure({
  label,
  children,
  className,
  initiallyOpen,
}: {
  label: ReactNode;
  children: ReactNode;
  className?: string;
  initiallyOpen?: boolean;
}) {
  const id = useId();
  const [open, setOpen] = useState(initiallyOpen ?? false);
  const Icon = open ? ChevronDown : ChevronRight;
  return (
    <div className={cn("min-w-0", className)}>
      <Button variant="ghost" type="button" aria-controls={id} aria-expanded={open}
        onClick={() => setOpen(!open)} icon={<Icon aria-hidden="true" />} iconPosition="start">
        {label}
      </Button>
      <div id={id} hidden={!open} className="mt-3 min-w-0">{children}</div>
    </div>
  );
}
