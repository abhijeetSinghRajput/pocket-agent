import type { Metadata } from 'next';
import { ApiStatus } from '@/components/api-status';
import { ClaudeUsageCard } from '@/components/claude-usage';
import { HealthCheckCard } from '@/components/health-check';
import { NotificationSettings } from '@/components/notifications/notification-settings';
import { AdminLink, ProfileHeader, SignOutButton } from '@/components/profile-view';
import { ThemeSelector } from '@/components/theme';
import { SoundToggle } from '@/components/ui/sound';

export const metadata: Metadata = { title: 'Profile' };

/** Who is signed in, their Claude plan usage, and the few settings there are. */
export default function ProfilePage() {
  return (
    <>
      <h1 className="sr-only">Profile</h1>
      <div className="stagger flex flex-col gap-3">
        <ProfileHeader />
        <AdminLink />
        <ClaudeUsageCard />
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-card px-4 py-3">
          <h2 className="text-sm font-medium">Theme</h2>
          <ThemeSelector />
        </section>
        <section className="flex items-center justify-between gap-3 rounded-xl bg-card px-4 py-2">
          <h2 className="text-sm font-medium">Sounds</h2>
          <SoundToggle className="size-9 rounded-lg" />
        </section>
        <section className="rounded-xl bg-card p-4" aria-labelledby="notification-settings-heading">
          <h2
            id="notification-settings-heading"
            className="mb-3 text-xs font-semibold tracking-wide text-muted-foreground uppercase"
          >
            Notifications
          </h2>
          <NotificationSettings />
        </section>
        <HealthCheckCard />
        <ApiStatus />
        <SignOutButton />
      </div>
    </>
  );
}
