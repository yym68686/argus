"use client";

import { useId, type ReactNode } from "react";
import { CircleAlert, Inbox } from "lucide-react";
import { useReducedMotion } from "motion/react";
import { MagicCard } from "@/components/magicui/magic-card";
import { NumberTicker } from "@/components/magicui/number-ticker";
import { Ripple } from "@/components/magicui/ripple";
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

export function MetricsSection({ title, children }: { title: string; children: ReactNode }) {
  const t = useT();
  return (
    <section aria-label={t(title)} className="grid min-w-0 grid-cols-2 gap-3 @3xl:grid-cols-4 @3xl:gap-5">
      {children}
    </section>
  );
}

export function AnimatedValue({ value }: { value: string }) {
  const reducedMotion = useReducedMotion();
  const parts = value.match(/^(\$?)([0-9,]+)(\.\d+)?([KMBT]?)$/);
  if (reducedMotion || !parts || !Number.isFinite(Number(parts[2].replaceAll(",", "")))) return <>{value}</>;
  const [, prefix, integer, fraction = "", suffix] = parts;
  return <>
    <span className="sr-only">{value}</span>
    <span aria-hidden>{prefix}<NumberTicker className="tracking-[inherit] text-inherit dark:text-inherit"
      value={Number(integer.replaceAll(",", "") + fraction)} decimalPlaces={Math.max(0, fraction.length - 1)} />{suffix}</span>
  </>;
}

export function Stat({ label, value, tone = "default", hint, className, icon, loading }: {
  label: string;
  value: string;
  tone?: "primary" | "default";
  hint?: string;
  loading?: boolean;
  className?: string;
  icon?: ReactNode;
}) {
  const t = useT();
  return (
    <MagicCard className={cn("min-w-0 rounded-2xl p-4 shadow-panel @3xl:p-5", className)}
      gradientFrom="#ff844c" gradientTo="#ffbd8d" gradientColor="#ff8047" gradientOpacity={.05}>
      <div className="flex min-w-0 items-center gap-2 text-[13px] font-medium text-muted-foreground [&_svg]:size-4">
        {icon}{t(label)}
      </div>
      <div className={cn("mt-3 text-[clamp(1.35rem,3.5cqw,1.8rem)] leading-tight font-semibold tracking-[-.04em] wrap-anywhere tabular-nums",
        tone === "primary" && "text-highlight")}>
        {loading ? <Skeleton className="my-[.125em] h-[1em] w-[50%]" /> : <AnimatedValue value={value} />}
      </div>
      {hint && <p className="mt-2 text-xs text-muted-foreground">{hint}</p>}
    </MagicCard>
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

export function EmptyState({ title, body, icon }: { title: string; body?: string; icon?: ReactNode }) {
  const t = useT();
  return (
    <div className="relative isolate grid min-h-44 place-content-center justify-items-center overflow-hidden px-3 py-6 text-center">
      <div aria-hidden className="pointer-events-none absolute top-0 -z-10 h-32 w-full overflow-hidden text-muted-foreground opacity-50">
        <Ripple mainCircleSize={58} mainCircleOpacity={.12} numCircles={4} />
      </div>
      <span className="icon-box mb-4 size-11 rounded-2xl bg-background shadow-sm">{icon || <Inbox />}</span>
      <p className="font-semibold">{t(title)}</p>
      {body && <p className="mt-1.5 max-w-sm text-[13px] leading-relaxed text-muted-foreground">{t(body)}</p>}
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
