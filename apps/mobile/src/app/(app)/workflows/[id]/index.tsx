import { useLocalSearchParams } from 'expo-router';
import { WorkflowDetailScreen } from '@/features/workflows/workflow-detail-screen';

export default function WorkflowRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <WorkflowDetailScreen workflowId={id} />;
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
