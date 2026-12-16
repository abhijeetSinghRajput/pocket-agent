import { useLocalSearchParams } from 'expo-router';
import { RunDetailScreen } from '@/features/workflows/run-detail-screen';

export default function WorkflowRunRoute() {
  const { id, runId } = useLocalSearchParams<{ id: string; runId: string }>();
  return <RunDetailScreen workflowId={id} runId={runId} />;
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
