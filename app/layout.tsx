import type { Metadata } from "next";
import { Playfair_Display, IBM_Plex_Sans, IBM_Plex_Mono } from "next/font/google";
import { ClerkProvider } from "@clerk/nextjs";
import "./globals.css";
import "./design-system.css";

const playfair = Playfair_Display({
  subsets: ["latin"],
  weight: ["400", "600", "700"],
  variable: "--font-playfair",
  display: "swap",
});

const ibmPlexSans = IBM_Plex_Sans({
  subsets: ["latin"],
  weight: ["400", "500"],
  variable: "--font-ibm-plex-sans",
  display: "swap",
});

const ibmPlexMono = IBM_Plex_Mono({
  subsets: ["latin"],
  weight: ["400", "500"],
  variable: "--font-ibm-plex-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: "OpenPulse — SA Political Intelligence",
  description: "Real-time South African public sentiment intelligence terminal",
  icons: {
    icon: '/favicon.svg',
    shortcut: '/favicon.svg',
    apple: '/favicon.svg',
    other: [
      { rel: 'apple-touch-icon', url: '/favicon.svg' },
      { rel: 'mask-icon', url: '/favicon.svg', color: '#C8371A' },
    ],
  },
  themeColor: '#C8371A',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // `dynamic` is required, not cosmetic: clerkMiddleware's strict CSP emits
  // `script-src 'strict-dynamic' 'nonce-...'`, which makes browsers ignore every
  // host-source entry. Only this prop mounts DynamicClerkScripts, which reads the
  // per-request `x-nonce` header and stamps it onto the Clerk script tag. Without
  // it the tag renders unnonced and clerk.browser.js is blocked outright.
  return (
    <ClerkProvider dynamic>
      <html lang="en">
        <body
          className={`${playfair.variable} ${ibmPlexSans.variable} ${ibmPlexMono.variable} antialiased`}
        >
          <link rel="preconnect" href="https://fonts.googleapis.com" />
          <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
          {children}
        </body>
      </html>
    </ClerkProvider>
  );
}
