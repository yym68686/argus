import { useId, type ReactNode } from "react";

import { GlassBadge } from "@/components/liquid-glass/glass-badge";
import { cn } from "@/lib/utils";

export function ContentSection({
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
  const heading = useId();
  return (
    <section aria-labelledby={heading} className={cn("min-w-0 border-t border-black/10 pt-5 dark:border-white/10", className)}>
      <header className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          {eyebrow ? <p className="mb-1 text-xs font-medium text-neutral-600 dark:text-neutral-400">{eyebrow}</p> : null}
          <h2 id={heading} className="wrap-anywhere text-lg font-semibold">{title}</h2>
          {subtitle ? <p className="mt-1 max-w-prose text-sm text-neutral-600 dark:text-neutral-400">{subtitle}</p> : null}
        </div>
        {action ? <div className="min-w-0 max-w-full">{action}</div> : null}
      </header>
      <div className={cn("min-w-0", contentClassName)}>{children}</div>
    </section>
  );
}

export function MetricsSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <ContentSection title={title} contentClassName="grid gap-x-4 gap-y-4 @sm:grid-cols-2 @2xl:grid-cols-4">
      {children}
    </ContentSection>
  );
}

export function Stat({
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
  return (
    <div className={cn("grid min-w-0 content-start gap-1.5 border-l border-black/10 pl-3 dark:border-white/15", className)}>
      <div className="text-sm font-medium text-neutral-700 dark:text-neutral-300">{label}</div>
      <div className={cn("break-words font-semibold leading-tight tracking-tight tabular-nums", tone === "primary" ? "text-3xl" : "text-xl")}>{value}</div>
      {hint ? <p className="text-xs text-neutral-600 dark:text-neutral-400">{hint}</p> : null}
    </div>
  );
}

export function RecordField({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className="grid min-w-0 gap-1">
      <dt className="text-xs font-medium text-neutral-600 dark:text-neutral-400">{label}</dt>
      <dd className={cn("min-w-0 wrap-anywhere", className)}>{children}</dd>
    </div>
  );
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
    <div className="min-w-0 border-b border-black/10 py-2 dark:border-white/10">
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
    <div className="py-4">
      <p className="text-base font-medium text-neutral-900 dark:text-white">{title}</p>
      {body ? <p className="mt-1 max-w-prose text-sm text-neutral-600 dark:text-neutral-400">{body}</p> : null}
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cn("bg-black/10 dark:bg-white/10 rounded-xl", className)} />;
}

export function InlineError({ message }: { message: string }) {
  return (
    <div role="alert" className="border-l-2 border-red-600 px-3 py-2 text-sm leading-6 text-red-700 dark:border-red-400 dark:text-red-300">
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
