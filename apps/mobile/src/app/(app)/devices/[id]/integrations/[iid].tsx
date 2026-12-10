import { useLocalSearchParams } from 'expo-router';
import { IntegrationDetailScreen } from '@/features/integrations/integration-detail-screen';

export default function IntegrationDetailRoute() {
  const { id, iid, connect } = useLocalSearchParams<{ id: string; iid: string; connect?: string }>();
  return <IntegrationDetailScreen deviceId={id} integrationId={iid} connect={connect === '1'} />;
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
