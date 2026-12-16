import type { Metadata } from 'next';
import { RunDetail } from '@/components/workflows/run-detail';

export const metadata: Metadata = { title: 'Workflow run' };

/** One run of a workflow (notifications link here). */
export default async function WorkflowRunPage({
  params,
}: {
  params: Promise<{ id: string; runId: string }>;
}) {
  const { id, runId } = await params;
  return <RunDetail workflowId={id} runId={runId} />;
}
