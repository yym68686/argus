import "@/app/globals.css";

import type { Metadata, Viewport } from "next";
import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";
import { AdminGate } from "@/components/admin-gate";
import { Notifications } from "@/components/argus-ui/notifications";

const themeInit = `try { document.documentElement.classList.toggle("dark", localStorage.getItem("argus-theme") !== "light") } catch {}`;

export const metadata: Metadata = {
  description: "Manage agents, runtime sessions and API access on your Argus gateway.",
};
export const viewport: Viewport = { width: "device-width", initialScale: 1, interactiveWidget: "resizes-content" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInit }} />
      </head>
      <body className={`${GeistSans.variable} ${GeistMono.variable} min-h-dvh antialiased`}>
        <a href="#argus-main" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:rounded-lg focus:border focus:bg-background focus:px-3 focus:py-2">
          Skip to content
        </a>
        <AdminGate>{children}</AdminGate>
        <Notifications />
      </body>
    </html>
  );
}
