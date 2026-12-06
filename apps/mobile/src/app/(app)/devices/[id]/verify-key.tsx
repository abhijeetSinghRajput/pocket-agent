import { useLocalSearchParams } from 'expo-router';
import { VerifyKeyScreen } from '@/features/integrations/verify-key-screen';

export default function VerifyKeyRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <VerifyKeyScreen deviceId={id} />;
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
