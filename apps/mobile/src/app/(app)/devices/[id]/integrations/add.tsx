import { useLocalSearchParams } from 'expo-router';
import { AddIntegrationScreen } from '@/features/integrations/add-integration-screen';

export default function AddIntegrationRoute() {
  // name and url: a community server picked in Browse connectors, straight to its untrusted-server warning.
  const { id, name, url } = useLocalSearchParams<{ id: string; name?: string; url?: string }>();
  return <AddIntegrationScreen deviceId={id} remote={name && url ? { name, url } : undefined} />;
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
