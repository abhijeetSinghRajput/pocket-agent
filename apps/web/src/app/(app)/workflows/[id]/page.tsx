import type { Metadata } from 'next';
import { WorkflowDetail } from '@/components/workflows/workflow-detail';

export const metadata: Metadata = { title: 'Workflow' };

/** One workflow: actions, revisions, drafts and runs. */
export default async function WorkflowPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <WorkflowDetail id={id} />;
}
