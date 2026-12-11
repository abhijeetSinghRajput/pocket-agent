import { useLocalSearchParams } from 'expo-router';
import { BrowseConnectorsScreen } from '@/features/integrations/browse-connectors-screen';

export default function BrowseConnectorsRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <BrowseConnectorsScreen deviceId={id} />;
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
