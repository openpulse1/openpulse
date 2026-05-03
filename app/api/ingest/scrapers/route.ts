import { NextRequest, NextResponse } from 'next/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { scrapeSource } from '@/lib/scrapers/base-scraper';
import type { ScraperConfig, ScrapeResult } from '@/types';

export const maxDuration = 300;

const CONFIGS: ScraperConfig[] = [
  {
    name: 'IEC',
    source_type: 'iec_scrape',
    feed_name: 'Electoral Commission of South Africa',
    listing_url: 'https://www.elections.org.za/content/About-Us/News/',
    article_url_prefix: 'https://www.elections.org.za',
    selectors: {
      article_links: "a[href*='/content/About-Us/News/']",
      title: 'h1, .article-title, .page-title',
      body: '.article-body, .content-body, main p',
      date: '.article-date, .date, time',
    },
    redis_prefix: 'iec',
    dedup_ttl_hours: 168,
  },
  {
    name: 'SIU',
    source_type: 'siu_scrape',
    feed_name: 'Special Investigating Unit',
    listing_url: 'https://www.siu.org.za/media-room/media-releases/',
    article_url_prefix: 'https://www.siu.org.za',
    selectors: {
      article_links: '.media-release a, .post a, article a',
      title: 'h1, .entry-title',
      body: '.entry-content, .post-content, article p',
      date: '.entry-date, .post-date, time',
    },
    redis_prefix: 'siu',
    dedup_ttl_hours: 168,
  },
  {
    name: 'Public Protector',
    source_type: 'pp_scrape',
    feed_name: 'Office of the Public Protector',
    listing_url: 'https://www.publicprotector.org/en/media-centre/media-releases',
    article_url_prefix: 'https://www.publicprotector.org',
    selectors: {
      article_links: '.media-release a, .views-row a, .item a',
      title: 'h1, .page-header',
      body: '.field-body, .view-content p, article p',
      date: '.date-display-single, .field-date, time',
    },
    redis_prefix: 'pp',
    dedup_ttl_hours: 168,
  },
  {
    name: 'AGSA',
    source_type: 'agsa_scrape',
    feed_name: 'Auditor-General South Africa',
    listing_url: 'https://www.agsa.co.za/Reporting/MediaReleases.aspx',
    article_url_prefix: 'https://www.agsa.co.za',
    selectors: {
      article_links: '.media-release a, .news-item a, td a',
      title: 'h1, .page-title, h2',
      body: '.content p, .body-text p, main p',
      date: '.date, .news-date, td',
    },
    redis_prefix: 'agsa',
    dedup_ttl_hours: 168,
  },
  {
    name: 'SAPS',
    source_type: 'saps_scrape',
    feed_name: 'South African Police Service',
    listing_url: 'https://www.saps.gov.za/newsroom/msspeechlist.php',
    article_url_prefix: 'https://www.saps.gov.za',
    selectors: {
      article_links: "a[href*='newsroom'], a[href*='speech']",
      title: 'h1, h2, .title',
      body: '.content p, td p, article p',
      date: '.date, td',
    },
    redis_prefix: 'saps',
    dedup_ttl_hours: 168,
  },
];

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const start = Date.now();

  const settled = await Promise.allSettled(
    CONFIGS.map((config) => scrapeSource(config))
  );

  const results: ScrapeResult[] = settled.map((s, i) => {
    if (s.status === 'fulfilled') {
      return s.value;
    }
    return {
      source: CONFIGS[i].name,
      articles_found: 0,
      articles_matched: 0,
      articles_saved: 0,
      errors: [s.reason instanceof Error ? s.reason.message : 'Unknown error'],
      duration_ms: 0,
    };
  });

  return NextResponse.json({
    success: true,
    results,
    total_saved: results.reduce((sum, r) => sum + r.articles_saved, 0),
    total_matched: results.reduce((sum, r) => sum + r.articles_matched, 0),
    duration_ms: Date.now() - start,
  });
}

export const POST = GET;
