import { load as cheerioLoad } from 'cheerio';
import { createHash } from 'crypto';
import { Redis } from '@upstash/redis';
import { createServiceClient } from '@/lib/supabase/server';
import { loadEntities, classifyArticle } from '@/lib/ai/keyword-classifier';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { ScraperConfig, ScrapeResult, Entity } from '@/types';

const MAX_ARTICLES_PER_RUN = 20;
const BODY_TRUNCATE_LENGTH = 3000;
const FETCH_TIMEOUT_MS = 15000;

function dedupKey(prefix: string, url: string): string {
  const hash = createHash('md5').update(url).digest('base64url').slice(0, 16);
  return `${prefix}:${hash}`;
}

function resolveUrl(href: string, prefix: string): string {
  if (href.startsWith('http://') || href.startsWith('https://')) {
    return href;
  }
  let base = prefix;
  while (base.endsWith('/')) {
    base = base.slice(0, -1);
  }
  const path = href.startsWith('/') ? href : `/${href}`;
  return `${base}${path}`;
}

async function fetchPage(url: string): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'OpenPulse/1.0 (South African public sentiment monitor)',
        'Accept': 'text/html,application/xhtml+xml',
      },
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} for ${url}`);
    }

    return await response.text();
  } finally {
    clearTimeout(timeout);
  }
}

export async function scrapeSource(
  config: ScraperConfig,
  supabase?: SupabaseClient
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

  const db = supabase ?? createServiceClient();

  let redis: Redis | null = null;
  try {
    redis = new Redis({
      url: process.env.UPSTASH_REDIS_REST_URL!,
      token: process.env.UPSTASH_REDIS_REST_TOKEN!,
    });
  } catch {
    result.errors.push('Redis unavailable — running without dedup');
  }

  // Load entities for keyword classification
  let entities: Entity[];
  try {
    entities = await loadEntities(db);
  } catch (err) {
    result.errors.push(`Failed to load entities: ${err instanceof Error ? err.message : 'unknown'}`);
    result.duration_ms = Date.now() - start;
    return result;
  }

  // Fetch listing page
  let listingHtml: string;
  try {
    listingHtml = await fetchPage(config.listing_url);
  } catch (err) {
    result.errors.push(`Failed to fetch listing: ${err instanceof Error ? err.message : 'unknown'}`);
    result.duration_ms = Date.now() - start;
    return result;
  }

  // Extract article links
  const $ = cheerioLoad(listingHtml);
  const links: string[] = [];
  $(config.selectors.article_links).each((_, el) => {
    const href = $(el).attr('href');
    if (href && !links.includes(href)) {
      links.push(href);
    }
  });

  const articleUrls = links
    .map((href) => resolveUrl(href, config.article_url_prefix))
    .slice(0, MAX_ARTICLES_PER_RUN);

  result.articles_found = articleUrls.length;

  // Process each article
  for (const url of articleUrls) {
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
      detailHtml = await fetchPage(url);
    } catch (err) {
      result.errors.push(`Fetch failed: ${url} — ${err instanceof Error ? err.message : 'unknown'}`);
      continue;
    }

    const detail = cheerioLoad(detailHtml);

    // Extract fields using selector fallback chain
    const title = extractText(detail, config.selectors.title) ?? '';
    const body = (extractText(detail, config.selectors.body) ?? '').slice(0, BODY_TRUNCATE_LENGTH);
    const dateStr = extractText(detail, config.selectors.date) ?? '';

    if (!title && !body) {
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
    let publishedAt: string | null = null;
    if (dateStr) {
      const parsed = new Date(dateStr);
      if (!isNaN(parsed.getTime())) {
        publishedAt = parsed.toISOString();
      }
    }

    // Insert into articles table
    try {
      const { error: insertErr } = await db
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
          { onConflict: 'url_hash' }
        );

      if (insertErr) {
        result.errors.push(`DB insert failed: ${url} — ${insertErr.message}`);
        continue;
      }

      result.articles_saved++;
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
