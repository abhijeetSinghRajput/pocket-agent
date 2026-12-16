import type { Metadata } from 'next';
import { AsksView } from '@/components/workflows/asks-view';

export const metadata: Metadata = { title: 'Run approvals' };

export default function WorkflowAsksPage() {
  return <AsksView />;
}
