import type { ReactNode } from "react";

import { GlassBadge } from "@/components/liquid-glass/glass-badge";
import { GlassCard } from "@/components/liquid-glass/glass-card";
import { cn } from "@/lib/utils";

export function PanelCard({
  eyebrow,
  title,
  subtitle,
  action,
  children,
  className,
  contentClassName,
}: {
  eyebrow?: string;
  title: string;
  subtitle?: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  contentClassName?: string;
}) {
  return (
    <section className={cn("min-w-0 rounded-2xl border border-black/10 bg-black/5 dark:border-white/10 dark:bg-white/5 rounded-[22px] p-4 md:p-5", className)}>
      <div className="mb-4 border-b border-black/10 dark:border-white/10 pb-3">
        <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
          <div className="min-w-0">
            {eyebrow ? <p className="mb-1 text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1.5">{eyebrow}</p> : null}
            <h2 className="text-sm font-semibold">{title}</h2>
            {subtitle ? <p className="mt-1 max-w-prose text-sm text-neutral-600 dark:text-neutral-400">{subtitle}</p> : null}
          </div>
          {action ? <div className="w-full md:w-auto md:max-w-[min(100%,40rem)]">{action}</div> : null}
        </div>
      </div>
      <div className={cn("min-w-0", contentClassName)}>{children}</div>
    </section>
  );
}

export function StatCard({
  label,
  value,
  tone = "default",
  hint,
  className,
}: {
  label: string;
  value: string;
  tone?: "primary" | "default";
  hint?: string;
  className?: string;
}) {
  const summary = (
    <div className="relative grid min-w-0 gap-1.5">
      <div className="block text-sm font-medium text-neutral-700 dark:text-neutral-300">{label}</div>
      <div className="break-words text-[clamp(1.45rem,2.3vw,2.45rem)] font-semibold leading-tight tracking-tight tabular-nums">{value}</div>
      {hint ? <p className="text-xs text-neutral-600 dark:text-neutral-400">{hint}</p> : null}
    </div>
  );
  const classes = cn("min-w-0 rounded-2xl border border-black/10 bg-black/5 dark:border-white/10 dark:bg-white/5 rounded-[18px] p-4 md:p-5", tone === "primary" && "", className);
  return tone === "primary"
    ? <GlassCard className={classes} tint={0.78} blur={2}>{summary}</GlassCard>
    : <div className={classes}>{summary}</div>;
}

export function Fact({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="min-w-0 border-l border-black/10 dark:border-white/10 py-1.5 pl-3">
      <div className="block text-sm font-medium text-neutral-700 dark:text-neutral-300">{label}</div>
      <div
        className={cn(
          "mt-2 break-words text-sm font-medium leading-6 text-neutral-900 dark:text-white",
          mono ? "font-mono text-[12.5px]" : null,
        )}
      >
        {value}
      </div>
    </div>
  );
}

export function EmptyState({ title, body }: { title: string; body?: string }) {
  return (
    <div className="border-y border-dashed border-black/10 dark:border-white/10 px-4 py-8 text-center">
      <span className="mx-auto grid size-10 place-items-center rounded-xl border border-black/10 dark:border-white/10 bg-neutral-200 dark:bg-neutral-700 text-blue-700 dark:text-blue-300" aria-hidden="true">–</span>
      <p className="mt-3 text-base font-medium text-neutral-900 dark:text-white">{title}</p>
      {body ? <p className="mx-auto mt-1 max-w-prose text-sm text-neutral-600 dark:text-neutral-400">{body}</p> : null}
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cn("bg-black/10 dark:bg-white/10 rounded-xl", className)} />;
}

export function InlineError({ message }: { message: string }) {
  return (
    <div role="alert" className="rounded-[18px] border border-red-600/36 dark:border-red-400/36 bg-red-600/10 px-4 py-3 text-sm leading-6 text-red-700 dark:text-red-300 ">
      <div>{message}</div>
    </div>
  );
}

export function Badge({
  children,
  tone,
}: {
  children: ReactNode;
  tone: "primary" | "success" | "warning" | "default";
}) {
  const textClass = {
    primary: "bg-blue-600/10 text-blue-700 dark:text-blue-300",
    success: "bg-green-600/10 text-green-700 dark:text-green-300",
    warning: "bg-amber-600/10 text-amber-800 dark:text-amber-300",
    default: "bg-neutral-200 dark:bg-neutral-700 text-neutral-600 dark:text-neutral-400",
  }[tone];
  if (typeof children === "string" && /^(web|tg|beta|new)$/i.test(children)) {
    return <GlassBadge className={textClass}>{children}</GlassBadge>;
  }
  return <span className={cn("inline-flex items-center rounded-md px-2 py-1 text-xs font-semibold", textClass)}>{children}</span>;
}
