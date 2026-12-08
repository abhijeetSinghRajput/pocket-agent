import type { MetadataRoute } from 'next';
import { SITE_URL } from '@/lib/site';

/** Only the public pages; everything else needs an account. */
export default function sitemap(): MetadataRoute.Sitemap {
  return [
    { url: `${SITE_URL}/`, changeFrequency: 'weekly', priority: 1 },
    { url: `${SITE_URL}/register`, changeFrequency: 'yearly', priority: 0.5 },
    { url: `${SITE_URL}/login`, changeFrequency: 'yearly', priority: 0.3 },
    { url: `${SITE_URL}/privacy`, changeFrequency: 'yearly' },
    { url: `${SITE_URL}/terms`, changeFrequency: 'yearly' },
  ];
}
