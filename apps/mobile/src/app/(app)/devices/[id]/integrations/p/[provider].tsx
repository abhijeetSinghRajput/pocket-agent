import { useLocalSearchParams } from 'expo-router';
import { ProviderScreen } from '@/features/integrations/provider-screen';

export default function ProviderRoute() {
  const { id, provider } = useLocalSearchParams<{ id: string; provider: string }>();
  return <ProviderScreen deviceId={id} provider={provider} />;
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
