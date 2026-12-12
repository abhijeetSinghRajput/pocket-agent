import Image from 'next/image';
import Link from 'next/link';
import { Download, Globe, RefreshCw, ShieldCheck } from 'lucide-react';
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

/** Screenshots from the real app on a phone (public/screens), in the order they are shown. */
export type Screen = { src: string; alt: string; caption: string; width: number; height: number };

export async function DownloadSection({ screens }: { screens: Screen[] }) {
  const apk = await latestApk();
  const meta = apk ? `Version ${apk.versionName} · ${Math.round(apk.size / 1_000_000)} MB` : null;
  return (
    <section id="download" className="scroll-mt-20 overflow-hidden border-b">
      <div className="mx-auto max-w-6xl px-5 py-20 sm:px-8 sm:py-28">
        <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:items-end lg:gap-16">
          <div className="min-w-0">
            <h2 className="display text-5xl leading-[0.9] uppercase sm:text-7xl lg:text-[4.1rem]">
              Get the Android app
            </h2>
            <p className="mt-6 max-w-md text-[15px] text-pretty text-muted-foreground">
              Every chat, question and approval from your PC, with notifications the moment an agent needs you
              and a home-screen widget for your agents’ limits.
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
                <Globe className="size-4.5" aria-hidden />
                Use the web app
              </Link>
            </div>
            {meta && <p className="mt-3 text-xs text-muted-foreground">{meta} · Android 7 or newer</p>}
            <ul className="mt-8 grid gap-3 text-sm text-muted-foreground">
              <li className="flex gap-3">
                <RefreshCw className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
                <span className="text-pretty">
                  Install it once. New versions arrive inside the app, signed and checked before they apply.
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

        {screens.length > 0 && (
          // Phones in a row; on a small screen they scroll sideways.
          <div
            className="-mx-5 mt-14 flex snap-x snap-mandatory gap-5 overflow-x-auto px-5 pb-4 sm:-mx-8 sm:px-8 lg:mx-0 lg:grid lg:grid-cols-3 lg:gap-x-10 lg:gap-y-14 lg:overflow-visible lg:px-0"
            aria-label="Screenshots of the Pocket Agent Android app"
          >
            {screens.map((s) => (
              <figure
                key={s.src}
                className="w-[62%] shrink-0 snap-center sm:w-[38%] lg:mx-auto lg:w-full lg:max-w-65"
              >
                <div className="overflow-hidden rounded-[1.75rem] border-[5px] border-neutral-900 bg-neutral-900 shadow-[0_24px_48px_-20px_rgba(0,0,0,0.35)]">
                  <Image
                    src={s.src}
                    alt={s.alt}
                    width={s.width}
                    height={s.height}
                    sizes="(min-width: 1024px) 260px, (min-width: 640px) 38vw, 62vw"
                    className="block h-auto w-full rounded-[1.35rem]"
                  />
                </div>
                <figcaption className="mt-3 text-center text-xs text-muted-foreground">
                  {s.caption}
                </figcaption>
              </figure>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
