import { AsksScreen } from '@/features/workflows/asks-screen';

export default function WorkflowAsksRoute() {
  return <AsksScreen />;
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
