"use client";

import { Toaster, toast as notify } from "sonner";
import { useDarkTheme } from "./theme-button";

function safeMessage(message: string) {
  return message
    .replace(/([?&](?:token|api[_-]?key|secret)=)[^&\s"']+/gi, "$1[redacted]")
    .replace(/\bBearer\s+[\w.+/=~-]+/gi, "Bearer [redacted]")
    .replace(/\bsk-[\w-]{8,}/g, "[redacted]");
}

export const toast = {
  success: (message: string) => notify.success(safeMessage(message)),
  error: (message: string) => notify.error(safeMessage(message)),
};

export function Notifications() {
  const dark = useDarkTheme();
  return <Toaster theme={dark ? "dark" : "light"} position="bottom-right" closeButton richColors />;
}
