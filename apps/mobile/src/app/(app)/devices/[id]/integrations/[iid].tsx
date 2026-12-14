import { useLocalSearchParams } from 'expo-router';
import { IntegrationDetailScreen } from '@/features/integrations/integration-detail-screen';

export default function IntegrationDetailRoute() {
  const { id, iid, connect, back, view } = useLocalSearchParams<{
    id: string;
    iid: string;
    connect?: string;
    back?: string;
    view?: string;
  }>();
  return (
    <IntegrationDetailScreen
      deviceId={id}
      integrationId={iid}
      connect={connect === '1'}
      back={back === '1'}
      view={view === 'details' ? 'details' : 'tools'}
    />
  );
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
