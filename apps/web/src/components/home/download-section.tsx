import Link from 'next/link';
import { Download, RefreshCw, ShieldCheck, Smartphone } from 'lucide-react';
import { AppCarousel } from '@/components/home/app-carousel';
import { buttonVariants } from '@/components/ui/button';

/** The Android app's release: the APK and the manifest the app itself checks for updates. */
const RELEASE = 'https://github.com/abhijeetSinghRajput/pocket-agent/releases/download/mobile-preview';
const APK_URL = `${RELEASE}/pocket-agent.apk`;

type Latest = { versionName: string; size: number; sha256?: string };

/** The APK's version and size, from the same latest.json the app reads (re-checked hourly). */
async function latestApk(): Promise<Latest | null> {
  try {
    const res = await fetch(`${RELEASE}/latest.json`, { next: { revalidate: 3600 } });
    if (!res.ok) return null;
    const j = (await res.json()) as Partial<Latest>;
    return typeof j.versionName === 'string' && typeof j.size === 'number'
      ? { versionName: j.versionName, size: j.size, ...(j.sha256 ? { sha256: j.sha256 } : {}) }
      : null;
  } catch {
    return null;
  }
}

export async function DownloadSection() {
  const apk = await latestApk();
  const meta = apk ? `Version ${apk.versionName} · ${Math.round(apk.size / 1_000_000)} MB` : null;
  return (
    <section id="download" className="scroll-mt-20 overflow-hidden border-b">
      <div className="mx-auto max-w-6xl px-5 pt-20 pb-14 sm:px-8 sm:pt-28">
        <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:items-end lg:gap-16">
          <div className="min-w-0">
            <h2 className="display text-5xl leading-[0.9] uppercase sm:text-7xl lg:text-[4.1rem]">
              Get the app
            </h2>
            <p className="mt-6 max-w-md text-[15px] text-pretty text-muted-foreground">
              Every chat, question and approval from your PC, with notifications the moment an agent needs
              you. An app on Android, and a web app on your iPhone’s Home Screen.
            </p>
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-3">
              <a
                href={APK_URL}
                download
                className={buttonVariants({
                  size: 'lg',
                  className: 'raise-ink h-12 rounded-xl px-5 text-[15px] text-white',
                })}
              >
                <Download className="size-4.5" aria-hidden />
                Download for Android
              </a>
              <Link
                href="/register"
                className={buttonVariants({
                  variant: 'outline',
                  size: 'lg',
                  className: 'h-12 rounded-xl text-[15px]',
                })}
              >
                <Smartphone className="size-4.5" aria-hidden />
                iPhone (web app)
              </Link>
            </div>
            {meta && (
              <p className="mt-3 text-xs text-muted-foreground">Android: {meta} · Android 7 or newer</p>
            )}
            <ul className="mt-8 grid gap-3 text-sm text-muted-foreground">
              <li className="flex gap-3">
                <RefreshCw className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
                <span className="text-pretty">
                  Install it once. New versions arrive inside the app, signed and checked before they apply.
                </span>
              </li>
              <li className="flex gap-3">
                <Smartphone className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
                <span className="text-pretty">
                  On iPhone, open Pocket Agent in Safari, tap Share, then Add to Home Screen. Notifications
                  work on iOS 16.4 and newer.
                </span>
              </li>
              <li className="flex gap-3">
                <ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
                <span className="text-pretty">
                  Not on Google Play yet: Android asks you to allow installs from your browser the first time.
                </span>
              </li>
            </ul>
          </div>
        </div>
      </div>
      {/* Full width, so the outer phones bend off the edges of the page. */}
      <AppCarousel className="mb-8 sm:mb-12" />
    </section>
  );
}
