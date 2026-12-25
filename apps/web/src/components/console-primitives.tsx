"use client";

import { useId, type ReactNode } from "react";
import { CircleAlert } from "lucide-react";
import { Badge as Label } from "@/components/ui/badge";
import { Skeleton as Placeholder } from "@/components/ui/skeleton";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export function ContentSection({
  eyebrow, title, subtitle, action, children, className, contentClassName, icon,
}: {
  eyebrow?: string;
  title: string;
  subtitle?: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  contentClassName?: string;
  icon?: ReactNode;
}) {
  const t = useT();
  const heading = useId();
  return (
    <section aria-labelledby={heading} className={cn("panel p-4 sm:p-5", className)}>
      <header className="mb-5 flex min-w-0 flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          {icon && <span className="icon-box">{icon}</span>}
          <div className="min-w-0">
            {eyebrow && <p className="kicker mb-1">{t(eyebrow)}</p>}
            <h2 id={heading} className="text-[17px] leading-snug font-semibold tracking-tight">{t(title)}</h2>
            {subtitle && <p className="mt-1 max-w-prose text-[13px] leading-relaxed text-muted-foreground">{t(subtitle)}</p>}
          </div>
        </div>
        {action && <div className="min-w-0 max-w-full">{action}</div>}
      </header>
      <div className={cn("min-w-0", contentClassName)}>{children}</div>
    </section>
  );
}

export function Fact({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  const t = useT();
  return (
    <div className="min-w-0">
      <div className="text-xs text-muted-foreground">{t(label)}</div>
      <div className={cn("mt-1 font-medium wrap-anywhere", mono && "font-mono text-[12.5px] leading-5")}>{value}</div>
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <Placeholder aria-hidden className={cn("skeleton max-w-full bg-muted", className)} />;
}

export function InlineError({ message }: { message: string }) {
  const t = useT();
  return <div role="alert" className="flex min-w-0 items-start gap-2 rounded-xl border border-destructive/20 bg-destructive/5 p-3 text-sm wrap-anywhere text-destructive">
    <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" /><span>{t(message)}</span>
  </div>;
}

export function Badge({ children, tone }: {
  children: ReactNode;
  tone: "primary" | "success" | "warning" | "danger" | "default";
}) {
  const color = {
    primary: "bg-primary/12 text-highlight",
    success: "bg-positive/10 text-positive",
    warning: "bg-warning/10 text-warning",
    danger: "bg-destructive/10 text-destructive",
    default: "bg-muted text-muted-foreground",
  }[tone];
  return (
    <Label variant="outline" className={cn("status-badge max-w-full gap-1.5 rounded-md border-transparent px-2 py-0.5 text-xs font-medium wrap-anywhere", color)}>
      {["success", "warning", "danger"].includes(tone) && <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-current" />}
      {children}
    </Label>
  );
}
