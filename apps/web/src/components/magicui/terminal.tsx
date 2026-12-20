import { cn } from "@/lib/utils";

// Adapted from Magic UI Terminal. Command output must be immediate and selectable.
export function Terminal({ children, className, label }: {
  children: React.ReactNode;
  className?: string;
  label: string;
}) {
  return (
    <div
      className={cn(
        "min-w-0 w-full rounded-xl border border-white/10 bg-[#0b0c0f] text-zinc-100",
        className
      )}
    >
      <div className="flex items-center gap-3 border-b border-white/10 px-4 py-3">
        <div className="flex flex-row gap-x-1.5">
          <div className="h-2 w-2 rounded-full bg-red-500"></div>
          <div className="h-2 w-2 rounded-full bg-yellow-500"></div>
          <div className="h-2 w-2 rounded-full bg-green-500"></div>
        </div>
        <span className="font-mono text-xs text-zinc-400">{label}</span>
      </div>
      <pre tabIndex={0} aria-label={label} className="max-h-96 overflow-auto p-4 font-mono text-xs leading-relaxed">
        <code>{children}</code>
      </pre>
    </div>
  );
}
