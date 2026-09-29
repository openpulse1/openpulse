import { load as cheerioLoad } from 'cheerio';
import { createHash } from 'crypto';
import { Redis } from '@upstash/redis';
import { createServiceClient } from '@/lib/supabase/server';
import { loadEntities, classifyArticle } from '@/lib/ai/keyword-classifier';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { ScraperConfig, ScrapeResult, Entity } from '@/types';
import { boundedFetch } from '@/lib/cron/bounded-fetch';
import { agsaPublicationDate } from './agsa';
import { fetchPublisher } from './publisher-fetch';
import { discoverArticles } from './discover-articles';
import { parsePDF } from '@/lib/knowledge/parse-pdf';

const BODY_TRUNCATE_LENGTH = 3000;

function dedupKey(prefix: string, url: string): string {
  const hash = createHash('md5').update(url).digest('base64url').slice(0, 16);
  return `${prefix}:${hash}`;
}

async function fetchPage(url: string, deadline: number) {
  if (Date.now() >= deadline) throw new Error('SCRAPER_DEADLINE');
  const page = await fetchPublisher(url, deadline);
  if (page.status < 200 || page.status >= 300) throw new Error(`PUBLISHER_HTTP_${page.status}`);
  return page;
}

export async function scrapeSource(
  config: ScraperConfig,
  supabase?: SupabaseClient,
  deadline = Date.now() + 220_000,
): Promise<ScrapeResult> {
  const start = Date.now();
  const result: ScrapeResult = {
    source: config.name,
    articles_found: 0,
    articles_matched: 0,
    articles_saved: 0,
    errors: [],
    duration_ms: 0,
  };

  const db = supabase ?? createServiceClient(boundedFetch(deadline));

  let redis: Redis | null = null;
  try {
    redis = new Redis({
      url: process.env.UPSTASH_REDIS_REST_URL!,
      token: process.env.UPSTASH_REDIS_REST_TOKEN!,
      retry: { retries: 0 },
      signal: () => AbortSignal.timeout(Math.max(0, Math.min(3000, deadline - Date.now()))),
    });
  } catch {
    result.errors.push('Redis unavailable — running without dedup');
  }

  // Load entities for keyword classification
  let entities: Entity[];
  try {
    entities = await loadEntities(db);
    if (entities.length === 0) throw new Error('NO_ACTIVE_ENTITIES');
  } catch (err) {
    result.errors.push(`Failed to load entities: ${err instanceof Error ? err.message : 'unknown'}`);
    result.duration_ms = Date.now() - start;
    return result;
  }

  let articleUrls: string[];
  try {
    const listing = await fetchPage(config.listing_url, deadline);
    articleUrls = await discoverArticles(config, listing.body.toString('utf8'), listing.cookies, deadline);
  } catch (err) {
    result.errors.push(`Failed to fetch listing: ${err instanceof Error ? err.message : 'unknown'}`);
    result.duration_ms = Date.now() - start;
    return result;
  }

  result.articles_found = articleUrls.length;
  if (articleUrls.length === 0) result.errors.push('NO_ARTICLE_LINKS');

  // Process each article
  for (const url of articleUrls) {
    if (Date.now() >= deadline) {
      result.errors.push('SCRAPER_DEADLINE');
      break;
    }
    const key = dedupKey(config.redis_prefix, url);

    // Check Redis dedup
    if (redis) {
      try {
        const seen = await redis.get(key);
        if (seen) continue;
      } catch {
        // Redis error — proceed without dedup
      }
    }

    // Fetch detail page
    let detailHtml: string;
    try {
      detailHtml = (await fetchPage(url, deadline)).body.toString('utf8');
    } catch (err) {
      result.errors.push(`Fetch failed: ${url} — ${err instanceof Error ? err.message : 'unknown'}`);
      continue;
    }

    const detail = cheerioLoad(detailHtml);

    // Extract fields using selector fallback chain
    const title = extractText(detail, config.selectors.title) ?? '';
    const dateNode = detail(config.selectors.date).first();
    const dateStr = dateNode.attr('datetime') ?? dateNode.attr('content') ?? extractText(detail, config.selectors.date) ?? '';
    // AGSA places its heading and publication wrapper inside the body column.
    // Read their fields first, then keep the article text without that chrome.
    if (config.source_type === 'agsa_scrape') {
      detail('article .column-block > h3, article .card-meta').remove();
    }
    let body = (extractText(detail, config.selectors.body) ?? '').slice(0, BODY_TRUNCATE_LENGTH);
    // Some public statements carry their substantive content only in an attachment.
    if (config.source_type === 'pp_scrape' && !body) {
      const href = detail('.field-name-field-media-file a[type^="application/pdf"]').first().attr('href');
      if (href) {
        try {
          const file = await fetchPage(new URL(href, url).href, deadline);
          if (!file.body.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('PUBLISHER_PDF_INVALID');
          body = (await parsePDF(file.body)).text.trim().slice(0, BODY_TRUNCATE_LENGTH);
        } catch {
          result.errors.push('PUBLISHER_ATTACHMENT_FAILED'); continue;
        }
      }
    }

    if (!title || !body) {
      result.errors.push(`Empty content: ${url}`);
      // Still mark as seen to avoid re-fetching
      if (redis) {
        try {
          await redis.set(key, '1', { ex: config.dedup_ttl_hours * 3600 });
        } catch { /* non-fatal */ }
      }
      continue;
    }

    // Classify against entities
    const entityMentions = classifyArticle(title, null, body, entities);

    if (entityMentions.length === 0) {
      // No entity matches — mark as seen and skip
      if (redis) {
        try {
          await redis.set(key, '1', { ex: config.dedup_ttl_hours * 3600 });
        } catch { /* non-fatal */ }
      }
      continue;
    }

    result.articles_matched++;

    // Build url_hash for DB dedup
    const urlHash = createHash('sha256').update(url).digest('hex');

    // Parse date
    let publishedAt: string | null = config.source_type === 'agsa_scrape' ? agsaPublicationDate(dateStr) : null;
    if (dateStr && config.source_type !== 'agsa_scrape') {
      const parsed = new Date(config.source_type === 'saps_scrape' ? dateStr.replaceAll('/', '-') : dateStr);
      if (!isNaN(parsed.getTime())) {
        publishedAt = parsed.toISOString();
      }
    }

    // Insert into articles table
    try {
      const { data: inserted, error: insertErr } = await db
        .from('articles')
        .upsert(
          {
            url,
            url_hash: urlHash,
            title,
            content: body,
            summary: null,
            author: null,
            published_at: publishedAt,
            source_feed_id: null,
            source_name: config.feed_name,
            source_tier: 3,
            entity_mentions: entityMentions,
            dominant_themes: [],
            issue_categories: [],
            classifier_stage: 'keyword',
            classifier_confidence: 0.3,
            model_used: 'keyword-v1',
            processing_error: null,
            retry_count: 0,
            last_retry_at: null,
          },
          { onConflict: 'url_hash', ignoreDuplicates: true }
        ).select('id');

      if (insertErr) {
        result.errors.push(`DB insert failed: ${url} — ${insertErr.message}`);
        continue;
      }

      result.articles_saved += inserted?.length ?? 0;
    } catch (err) {
      result.errors.push(`DB error: ${url} — ${err instanceof Error ? err.message : 'unknown'}`);
      continue;
    }

    // Mark as seen in Redis
    if (redis) {
      try {
        await redis.set(key, '1', { ex: config.dedup_ttl_hours * 3600 });
      } catch { /* non-fatal */ }
    }
  }

  result.duration_ms = Date.now() - start;
  return result;
}

function extractText(
  $: ReturnType<typeof cheerioLoad>,
  selectorChain: string
): string | null {
  // Try each selector separated by comma
  const selectors = selectorChain.split(',').map((s) => s.trim());
  for (const selector of selectors) {
    const el = $(selector).first();
    if (el.length > 0) {
      const text = el.text().trim();
      if (text) return text;
    }
  }
  return null;
}
