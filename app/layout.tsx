import type { Metadata, Viewport } from "next";
import { GeistSans } from "geist/font/sans";
import "./globals.css";
import "./glass.css";


export const metadata: Metadata = {
  title: {
    default: "Lumticket — Book bus trips & events in Malawi",
    template: "%s · Lumticket",
  },
  description:
    "Search bus routes and events, pick your seat, and confirm your ticket in a few taps.",
};

export const viewport: Viewport = {
  themeColor: "#e9edef",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={GeistSans.variable}>
      <body className={`${GeistSans.variable} min-h-screen antialiased`}>
        <main id="main">{children}</main>
       
      </body>
    </html>
  );
}
