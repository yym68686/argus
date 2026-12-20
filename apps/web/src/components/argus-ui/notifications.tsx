"use client";

import { Toaster, toast as notify } from "sonner";
import { useT } from "@/lib/i18n";
import { useDarkTheme } from "./theme-button";

function safeMessage(message: string) {
  return message
    .replace(/([?&](?:token|api[_-]?key|secret)=)[^&\s"']+/gi, "$1[redacted]")
    .replace(/\bBearer\s+[\w.+/=~-]+/gi, "Bearer [redacted]")
    .replace(/\bsk-[\w-]{8,}/g, "[redacted]");
}

function Notice({ message }: { message: string }) {
  const t = useT();
  return <>{t(safeMessage(message))}</>;
}

export const toast = {
  info: (message: string) => notify.info(<Notice message={message} />),
  success: (message: string) => notify.success(<Notice message={message} />),
  error: (message: string) => notify.error(<Notice message={message} />),
};

export function Notifications() {
  const t = useT();
  const dark = useDarkTheme();
  return <Toaster containerAriaLabel={t("Notifications")} toastOptions={{ closeButtonAriaLabel: t("Close notification") }} theme={dark ? "dark" : "light"} position="bottom-right" closeButton richColors />;
}
