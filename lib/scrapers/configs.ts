import type { ScraperConfig } from '@/types';
import { AGSA_CONFIG } from './agsa';

export const SCRAPER_CONFIGS: ScraperConfig[] = [
  {
    name: 'IEC',
    source_type: 'iec_scrape',
    feed_name: 'Electoral Commission of South Africa',
    listing_url: 'https://www.elections.org.za/pw/News-And-Media/News-List/IECNews',
    article_url_prefix: 'https://www.elections.org.za',
    selectors: {
      article_links: 'button[onclick*="uxNewsItemButton"]',
      title: '#MainContent_uxHeaderDesktop',
      body: '#MainContent_uxNewsArticle',
      date: '#MainContent_uxPublishedDate',
    },
    redis_prefix: 'iec',
    dedup_ttl_hours: 168,
  },
  {
    name: 'SIU',
    source_type: 'siu_scrape',
    feed_name: 'Special Investigating Unit',
    listing_url: 'https://www.siu.org.za/media-statements/',
    article_url_prefix: 'https://www.siu.org.za',
    selectors: {
      article_links: '.elementor-post__title a',
      title: '.elementor-widget-theme-post-title .elementor-heading-title',
      body: '.elementor-widget-theme-post-content',
      date: 'meta[property="article:published_time"], time',
    },
    redis_prefix: 'siu',
    dedup_ttl_hours: 168,
  },
  {
    name: 'Public Protector',
    source_type: 'pp_scrape',
    feed_name: 'Office of the Public Protector',
    listing_url: 'https://www.pprotect.org/?q=node/2514',
    article_url_prefix: 'https://www.pprotect.org',
    selectors: {
      article_links: '#qt-media_statement-ui-tabs1 a[href*="?q=content/"]',
      title: 'h1, .page-header',
      body: '.field-name-body',
      date: '.date-display-single',
    },
    redis_prefix: 'pp',
    dedup_ttl_hours: 168,
  },
  AGSA_CONFIG,
  {
    name: 'SAPS',
    source_type: 'saps_scrape',
    feed_name: 'South African Police Service',
    listing_url: 'https://www.saps.gov.za/newsroom/selnewslist.php',
    article_url_prefix: 'https://www.saps.gov.za',
    selectors: {
      article_links: 'form[action="/newsroom/selnewsdetails.php"]',
      title: '#tableformat th',
      body: '#tableformat tr:nth-child(5) td',
      date: '#tableformat tr:nth-child(3) td',
    },
    redis_prefix: 'saps',
    dedup_ttl_hours: 168,
  },
];

