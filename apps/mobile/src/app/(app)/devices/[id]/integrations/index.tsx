import { useLocalSearchParams } from 'expo-router';
import { IntegrationsListScreen } from '@/features/integrations/integrations-list-screen';

export default function DeviceIntegrationsRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <IntegrationsListScreen deviceId={id} />;
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
