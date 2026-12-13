import { useLocalSearchParams } from 'expo-router';
import { ConnectorDetailScreen } from '@/features/integrations/connector-detail-screen';

export default function ConnectorDetailRoute() {
  // entry: a Browse entry's id (`pa:<connector>` or `mcp:<listing>`).
  const { id, entry } = useLocalSearchParams<{ id: string; entry: string }>();
  return <ConnectorDetailScreen deviceId={id} entryId={entry} />;
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
