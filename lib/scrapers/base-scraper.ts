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
import { discoverPublicProtectorArticles, fetchPublicProtectorArticle, type PublicProtectorArticle } from './public-protector';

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
  const protectorArticles = new Map<string, PublicProtectorArticle>();
  const existingProtectorHashes = new Set<string>();
  try {
    if (config.source_type === 'pp_scrape') {
      const listing = await discoverPublicProtectorArticles(deadline);
      for (const item of listing) protectorArticles.set(item.url, item);
      articleUrls = [...protectorArticles.keys()];
      // The relaunch changed canonical URLs. Check the old aliases as well so
      // already enriched statements are preserved rather than reinserted.
      const hashes = [...new Set(listing.flatMap(item => [item.url, ...item.legacyUrls]
        .map(url => createHash('sha256').update(url).digest('hex'))))];
      if (hashes.length) {
        const { data, error } = await db.from('articles').select('url_hash').in('url_hash', hashes);
        if (error) throw new Error('PUBLISHER_DEDUP_LOOKUP_FAILED');
        for (const row of data ?? []) existingProtectorHashes.add(row.url_hash);
      }
    } else {
      const listing = await fetchPage(config.listing_url, deadline);
      articleUrls = await discoverArticles(config, listing.body.toString('utf8'), listing.cookies, deadline);
    }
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
    const protectorArticle = protectorArticles.get(url);
    if (protectorArticle && [url, ...protectorArticle.legacyUrls]
      .some(alias => existingProtectorHashes.has(createHash('sha256').update(alias).digest('hex')))) continue;

    // Check Redis dedup
    if (redis) {
      try {
        const seen = await redis.get(key);
        if (seen) continue;
      } catch {
        // Redis error — proceed without dedup
      }
    }

    let title = '';
    let body = '';
    let publishedAt: string | null = null;
    try {
      if (protectorArticle) {
        const detail = await fetchPublicProtectorArticle(protectorArticle, deadline);
        title = detail.title;
        body = detail.body;
        publishedAt = detail.publishedAt;
      } else {
        const detail = cheerioLoad((await fetchPage(url, deadline)).body.toString('utf8'));
        title = extractText(detail, config.selectors.title) ?? '';
        const dateNode = detail(config.selectors.date).first();
        const dateStr = dateNode.attr('datetime') ?? dateNode.attr('content') ?? extractText(detail, config.selectors.date) ?? '';
        if (config.source_type === 'agsa_scrape') {
          detail('article .column-block > h3, article .card-meta').remove();
          publishedAt = agsaPublicationDate(dateStr);
        } else if (dateStr) {
          const parsed = new Date(config.source_type === 'saps_scrape' ? dateStr.replaceAll('/', '-') : dateStr);
          if (!isNaN(parsed.getTime())) publishedAt = parsed.toISOString();
        }
        body = (extractText(detail, config.selectors.body) ?? '').slice(0, BODY_TRUNCATE_LENGTH);
      }
    } catch (err) {
      result.errors.push(`Fetch failed: ${url} — ${err instanceof Error ? err.message : 'unknown'}`);
      continue;
    }

    if (!title || !body) {
      result.errors.push(`Empty content: ${url}`);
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
