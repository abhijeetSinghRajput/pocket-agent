import { EncryptionCheckScreen } from '@/features/integrations/encryption-check-screen';

export default function EncryptionCheckRoute() {
  return <EncryptionCheckScreen />;
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
