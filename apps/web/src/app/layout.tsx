import "@/app/globals.css";

import type { Metadata } from "next";
import { GeistSans } from "geist/font/sans";

import { AdminGate } from "@/components/admin-gate";
import { Notifications } from "@/components/argus-ui/notifications";
import { cn } from "@/lib/utils";

const themeInit = `
try {
  document.documentElement.classList.toggle("dark", localStorage.getItem("argus-theme") !== "light");
} catch {}
`.trim();

export const metadata: Metadata = {
  title: { default: "Argus · Gateway Console", template: "%s · Argus" },
  description: "The Argus gateway operator console.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInit }} />
      </head>
      <body className={cn(GeistSans.className, "min-h-dvh scheme-light bg-white text-neutral-900 antialiased dark:scheme-dark dark:bg-neutral-900 dark:text-white")}>
        <a href="#argus-main" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:rounded-lg focus:border focus:border-black/10 dark:focus:border-white/10 focus:bg-white dark:focus:bg-neutral-900 focus:px-3 focus:py-2 focus:text-sm">
          Skip to content
        </a>
        <AdminGate>{children}</AdminGate>
        <Notifications />
      </body>
    </html>
  );
}
