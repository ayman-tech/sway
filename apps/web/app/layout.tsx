import type { Metadata, Viewport } from "next";
import "./globals.css";
import { QueryProvider } from "@/components/query-provider";
import { ThemeProvider } from "@/components/theme-provider";
import { PwaProvider } from "@/components/pwa-provider";
import { DASHBOARD_THEME_KEY, LANDING_THEME_KEY } from "@/lib/theme-preference";

// Set the document theme while HTML is still being parsed, before React starts.
const initializeTheme = `(() => {
  let preference = "system";
  try {
    const key = location.pathname === "/" ? ${JSON.stringify(LANDING_THEME_KEY)} : ${JSON.stringify(DASHBOARD_THEME_KEY)};
    const saved = localStorage.getItem(key);
    if (saved === "dark" || saved === "light") preference = saved;
  } catch {}
  const dark = preference === "dark" || (preference === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.documentElement.dataset.themePreference = preference;
})();`;

export const metadata: Metadata = {
  applicationName: "Sway",
  title: "Sway",
  description: "Tasks, calendar, reminders, and Google Calendar import in one focused app.",
  manifest: "/manifest.webmanifest",
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: "Sway",
  },
  icons: {
    icon: [
      { url: "/icons/sway-32.png", sizes: "32x32", type: "image/png" },
      { url: "/icons/sway-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icons/sway-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: [{ url: "/icons/sway-180.png", sizes: "180x180", type: "image/png" }],
  },
};

export const viewport: Viewport = {
  initialScale: 1,
  colorScheme: "light dark",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f4f5f7" },
    { media: "(prefers-color-scheme: dark)", color: "#12161d" },
  ],
  viewportFit: "cover",
  width: "device-width",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: initializeTheme }} />
      </head>
      <body>
        <ThemeProvider>
          <PwaProvider>
            <QueryProvider>{children}</QueryProvider>
          </PwaProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
