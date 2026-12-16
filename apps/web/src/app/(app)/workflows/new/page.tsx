import type { Metadata } from 'next';
import { WorkflowEditor } from '@/components/workflows/workflow-editor';

export const metadata: Metadata = { title: 'New workflow' };

/** A new workflow, saved as a draft (`?draft=<id>` continues one). */
export default async function NewWorkflowPage({
  searchParams,
}: {
  searchParams: Promise<{ draft?: string }>;
}) {
  const { draft } = await searchParams;
  return <WorkflowEditor draftId={typeof draft === 'string' ? draft : undefined} />;
}
