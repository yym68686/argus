import { cn } from "@/lib/utils";

export function ArgusMark({ className }: { className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 40 40" className={cn("size-8 text-primary", className)} fill="currentColor">
      <path d="M18.1 3.8a2.2 2.2 0 0 1 3.85 0L32.8 25c-2.8 1.55-5.65 2.64-8.57 3.55L20 18l-5.42 13.43a50.3 50.3 0 0 1-10.55 1.31L18.1 3.8ZM34.18 27.73 38 35h-11l-1.04-2.57a54.15 54.15 0 0 0 8.22-4.7Z" />
      <path d="M31 14.7c5-.63 8.2-.23 8.9 1.71C42.3 23.23 9 37.64 1.25 33.5-1 32.36.32 29.28 5.44 25.7c-2.4 2.44-2.88 3.54-2.36 4.23 3.04 4 34.76-7.48 34.34-13.04-.1-1.24-2.65-1.99-6.42-2.19Z" />
    </svg>
  );
}

export function Brand({ className }: { className?: string }) {
  return <span className={cn("inline-flex shrink-0 items-center gap-2 text-[21px] font-semibold tracking-[-.05em]", className)}>
    <ArgusMark />Argus
  </span>;
}
