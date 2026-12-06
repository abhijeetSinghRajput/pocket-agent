import { IntegrationsPickerScreen } from '@/features/integrations/integrations-picker-screen';

export default function IntegrationsRoute() {
  return <IntegrationsPickerScreen />;
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
