import type { Metadata } from 'next';
import { LegalPage } from '@/components/legal-page';

export const metadata: Metadata = {
  title: 'Privacy Policy',
  description: 'How Pocket Agent uses, stores and shares your data, including Google and Gmail data.',
  alternates: { canonical: '/privacy' },
};

export default function PrivacyPage() {
  return <LegalPage document="privacy" title="Privacy Policy" />;
}
