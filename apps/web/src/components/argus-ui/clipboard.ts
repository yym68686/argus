import { translateNow } from "@/lib/i18n";
import { toast } from "./notifications";

export async function copyText(text: string, label?: string): Promise<void> {
  if (!text.trim()) return;
  if (!navigator.clipboard?.writeText) {
    toast.error("Clipboard unavailable. Copy from a secure browser window.");
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    toast.success(label ? translateNow("{0} copied", translateNow(label)) : "Copied");
  } catch {
    toast.error("Copy failed. Check your browser’s clipboard permissions.");
  }
}
