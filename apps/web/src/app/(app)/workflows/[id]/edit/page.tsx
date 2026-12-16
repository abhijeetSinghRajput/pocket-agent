import type { Metadata } from 'next';
import { WorkflowEditor } from '@/components/workflows/workflow-editor';

export const metadata: Metadata = { title: 'Edit workflow' };

/** Edit a workflow (saved as a draft); `?draft=<id>` continues one of its drafts. */
export default async function EditWorkflowPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ draft?: string }>;
}) {
  const [{ id }, { draft }] = await Promise.all([params, searchParams]);
  return <WorkflowEditor workflowId={id} draftId={typeof draft === 'string' ? draft : undefined} />;
}
