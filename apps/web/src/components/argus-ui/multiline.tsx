"use client";

import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

// The official GlassInput is single-line; preserve native editing and composition.
export function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return <textarea className={cn("argus-multiline-editor w-full min-w-0 resize-y p-3 font-mono text-base", className)} {...props} />;
}
