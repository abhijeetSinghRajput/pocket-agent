import { useLocalSearchParams } from 'expo-router';
import { AddIntegrationScreen } from '@/features/integrations/add-integration-screen';

export default function AddIntegrationRoute() {
  // name and url: a community server picked in Browse connectors, straight to its untrusted-server warning.
  // step=remote: "Custom connector" from the Add a connector menu, straight to the address form.
  const { id, name, url, step } = useLocalSearchParams<{
    id: string;
    name?: string;
    url?: string;
    step?: string;
  }>();
  return (
    <AddIntegrationScreen
      deviceId={id}
      remote={name && url ? { name, url } : undefined}
      custom={step === 'remote'}
    />
  );
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
