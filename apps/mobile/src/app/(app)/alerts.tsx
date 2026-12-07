import { AlertsScreen } from '@/features/alerts/alerts-screen';

export default function AlertsRoute() {
  return <AlertsScreen />;
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
