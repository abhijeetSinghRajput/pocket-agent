import type { Metadata } from 'next';
import { LegalPage } from '@/components/legal-page';

export const metadata: Metadata = {
  title: 'Terms of Use',
  description: 'The terms that apply when you use Pocket Agent.',
  alternates: { canonical: '/terms' },
};

export default function TermsPage() {
  return <LegalPage document="terms" title="Terms of Use" />;
}
