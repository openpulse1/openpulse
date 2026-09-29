import type { ScraperConfig } from '@/types';

/** Public HTML listing and detail markup verified on 29 September 2026. */
export const AGSA_CONFIG: ScraperConfig = {
  name: 'AGSA',
  source_type: 'agsa_scrape',
  feed_name: 'Auditor-General South Africa',
  listing_url: 'https://www.agsa.co.za/whats-new/media-statements',
  article_url_prefix: 'https://www.agsa.co.za',
  selectors: {
    article_links: 'a[href^="https://www.agsa.co.za/news/"]',
    title: 'article .column-block > h3',
    body: 'article .column-block',
    date: 'article .card-meta p',
  },
  redis_prefix: 'agsa',
  dedup_ttl_hours: 168,
};

/** The publisher wraps its date in "Posted in Media statements on ...". */
export function agsaPublicationDate(text: string): string | null {
  const match = /\bon\s+(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\s*$/.exec(text.trim());
  if (!match) return null;
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const month = months.indexOf(match[2].toLowerCase());
  const day = Number(match[1]);
  const year = Number(match[3]);
  if (month < 0 || year < 1900) return null;
  const parsed = new Date(Date.UTC(year, month, day));
  if (parsed.getUTCMonth() !== month || parsed.getUTCDate() !== day) return null;
  return parsed.toISOString();
}
