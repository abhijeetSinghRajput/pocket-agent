import { useLocalSearchParams } from 'expo-router';
import { AsksScreen } from '@/features/workflows/asks-screen';

/** A run approval's notification opens the list with that request picked out. */
export default function WorkflowAskRoute() {
  const { askId } = useLocalSearchParams<{ askId: string }>();
  return <AsksScreen askId={askId} />;
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
