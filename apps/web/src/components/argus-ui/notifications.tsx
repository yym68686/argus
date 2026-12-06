"use client";

import { GlassToaster, toast as glassToast } from "@/components/liquid-glass/glass-toast";

function safeMessage(message: string) {
  return message
    .replace(/([?&](?:token|api[_-]?key|secret)=)[^&\s"']+/gi, "$1[redacted]")
    .replace(/\bBearer\s+[\w.+/=~-]+/gi, "Bearer [redacted]")
    .replace(/\bsk-[\w-]{8,}/g, "[redacted]");
}

export const toast = {
  success: (message: string) => glassToast.success(safeMessage(message)),
  error: (message: string) => glassToast.error(safeMessage(message)),
};

export function Notifications() {
  return <GlassToaster gather={false} aria-label="Notifications" />;
}
