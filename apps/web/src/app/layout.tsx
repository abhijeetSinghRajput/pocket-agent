import type { Metadata, Viewport } from 'next';
import { Geist, Geist_Mono } from 'next/font/google';
import type { ReactNode } from 'react';
import { ThemeProvider } from '@/components/theme';
import { SoundEffects } from '@/components/ui/sound';
import { AuthProvider } from '@/lib/auth';
import './globals.css';

const sans = Geist({ subsets: ['latin'], variable: '--font-geist-sans' });
const mono = Geist_Mono({ subsets: ['latin'], variable: '--font-geist-mono' });

export const metadata: Metadata = {
  title: { default: 'Pocket Agent', template: '%s · Pocket Agent' },
  description: 'Your agents. Your machines. Your control.',
  applicationName: 'Pocket Agent',
  // Installed to the Home Screen, iOS 16.4+ can receive web push.
  appleWebApp: { capable: true, title: 'Pocket Agent', statusBarStyle: 'default' },
  // `?v=2`: the logo changed (2026-12-13); a new address makes browsers drop the favicon they cached.
  icons: {
    icon: [
      { url: '/icons/favicon-32.png?v=2', sizes: '32x32', type: 'image/png' },
      { url: '/icons/favicon-16.png?v=2', sizes: '16x16', type: 'image/png' },
      { url: '/icons/icon-192.png?v=2', sizes: '192x192', type: 'image/png' },
    ],
    apple: '/icons/apple-touch-icon.png?v=2',
  },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  // The keyboard resizes the page (where supported), so fixed headers stay in view.
  interactiveWidget: 'resizes-content',
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#fcfcfc' },
    { media: '(prefers-color-scheme: dark)', color: '#16161a' },
  ],
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning className={`${sans.variable} ${mono.variable}`}>
      <body>
        <ThemeProvider>
          {/* Every press answers with a short sound (Kobra); muted from the speaker button */}
          <SoundEffects>
            <AuthProvider>{children}</AuthProvider>
          </SoundEffects>
        </ThemeProvider>
      </body>
    </html>
  );
}
