import { WorkflowsScreen } from '@/features/workflows/workflows-screen';

export default function WorkflowsRoute() {
  return <WorkflowsScreen />;
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
