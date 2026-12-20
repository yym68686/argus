import "@/app/globals.css";

import type { Metadata, Viewport } from "next";
import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";
import { LanguageProvider } from "@/components/argus-ui/language";
import { AdminGate } from "@/components/admin-gate";
import { Notifications } from "@/components/argus-ui/notifications";

// Match the static export's first paint to this browser before React hydrates.
const appearanceInit = `try {
  const root = document.documentElement;
  root.classList.toggle("dark", localStorage.getItem("argus-theme") !== "light");
  root.toggleAttribute("data-account-shell", Boolean(localStorage.getItem("argus.auth.sessionToken")));
  root.lang = localStorage.getItem("argus-language") || (navigator.language.toLowerCase().startsWith("zh") ? "zh-CN" : "en");
} catch {}`;

export const metadata: Metadata = {
  description: "Manage agents, runtime sessions and API access on your Argus gateway.",
};
export const viewport: Viewport = { width: "device-width", initialScale: 1, interactiveWidget: "resizes-content" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: appearanceInit }} />
      </head>
      <body className={`${GeistSans.variable} ${GeistMono.variable} min-h-dvh antialiased`}>
        <LanguageProvider>
          <AdminGate>{children}</AdminGate>
          <Notifications />
        </LanguageProvider>
      </body>
    </html>
  );
}
