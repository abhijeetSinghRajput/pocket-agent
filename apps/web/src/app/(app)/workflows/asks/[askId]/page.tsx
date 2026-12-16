import type { Metadata } from 'next';
import { AsksView } from '@/components/workflows/asks-view';

export const metadata: Metadata = { title: 'Run approval' };

/** One run approval (notifications link here), shown first. */
export default async function WorkflowAskPage({ params }: { params: Promise<{ askId: string }> }) {
  const { askId } = await params;
  return <AsksView askId={askId} />;
}
