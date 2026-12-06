"use client";

import type { ReactNode } from "react";
import {
  GlassAccordion,
  GlassAccordionContent,
  GlassAccordionItem,
  GlassAccordionList,
  GlassAccordionTrigger,
} from "@/components/liquid-glass/glass-accordion";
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
  return (
    <GlassAccordion className={cn("min-w-0", className)} defaultValue={initiallyOpen ? ["detail"] : []} keepMounted>
      <GlassAccordionList>
        <GlassAccordionItem value="detail">
          <GlassAccordionTrigger>{label}</GlassAccordionTrigger>
          <GlassAccordionContent className="min-w-0">{children}</GlassAccordionContent>
        </GlassAccordionItem>
      </GlassAccordionList>
    </GlassAccordion>
  );
}
