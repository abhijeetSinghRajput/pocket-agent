import { useLocalSearchParams } from 'expo-router';
import { WorkflowsScreen } from '@/features/workflows/workflows-screen';

export default function WorkflowsRoute() {
  // From a PC's page: only that PC's workflows.
  const { deviceId } = useLocalSearchParams<{ deviceId?: string }>();
  return <WorkflowsScreen deviceId={deviceId} />;
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
