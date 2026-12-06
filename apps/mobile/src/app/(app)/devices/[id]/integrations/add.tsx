import { useLocalSearchParams } from 'expo-router';
import { AddIntegrationScreen } from '@/features/integrations/add-integration-screen';

export default function AddIntegrationRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <AddIntegrationScreen deviceId={id} />;
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
