import { useLocalSearchParams } from 'expo-router';
import { DraftEditorScreen } from '@/features/workflows/draft-editor-screen';

/**
 * The draft editor: `deviceId` alone = a new workflow; with `workflowId` = an edit of its head
 * revision (`fromRev`: starting from that revision's content); `draftId` = an existing draft.
 */
export default function WorkflowEditRoute() {
  const { deviceId, workflowId, draftId, fromRev } = useLocalSearchParams<{
    deviceId: string;
    workflowId?: string;
    draftId?: string;
    fromRev?: string;
  }>();
  return (
    <DraftEditorScreen
      deviceId={deviceId}
      workflowId={workflowId || null}
      draftId={draftId || null}
      fromRev={fromRev ? Number(fromRev) : null}
    />
  );
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
