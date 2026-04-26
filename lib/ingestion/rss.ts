import Parser from 'rss-parser';
import { createHash } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { RssFeed, RssItem, ArticleInsert } from '@/types';

const parser = new Parser({
  timeout: 10000,
  headers: {
    'User-Agent': 'OpenPulse/1.0 (SA Sentiment Intelligence)',
  },
});

const HARD_DISCARD = [
  'nba', 'nfl', 'premier league', 'champions league',
  'kaizer chiefs', 'orlando pirates', 'bafana bafana',
  'springboks', 'lebron james', 'box office', 'album release',
  'recipe', 'fashion week', 'celebrity gossip',
];

const POLITICAL_SIGNAL = [
  'anc', 'da ', 'eff ', 'mk party', 'parliament', 'minister',
  'government', 'election', 'ramaphosa', 'malema', 'steenhuisen',
  'municipality', 'police', 'court', 'commission', 'budget',
  'corruption', 'south africa', 'gauteng', 'cape town',
  'johannesburg', 'durban', 'pretoria', 'lge', 'iec',
  'saps', 'hawks', 'npa', 'zondo', 'empd', 'president',
  'premier', 'mayoral', 'ward', 'coalition', 'gnu',
];

export function shouldDiscardArticle(title: string, content?: string | null): boolean {
  const text = `${title} ${content?.slice(0, 200) ?? ''}`.toLowerCase();

  const hasHardDiscard = HARD_DISCARD.some((t) => text.includes(t));
  const hasPoliticalSignal = POLITICAL_SIGNAL.some((t) => text.includes(t));

  if (hasPoliticalSignal) return false;
  if (hasHardDiscard) return true;
  return false;
}

export async function fetchFeed(feed: RssFeed): Promise<RssItem[]> {
  // SSRF guard: only allow http(s) schemes, block internal/cloud metadata IPs
  const feedUrl = new URL(feed.url);
  if (!['http:', 'https:'].includes(feedUrl.protocol)) {
    throw new Error(`Blocked non-HTTP feed URL scheme: ${feedUrl.protocol}`);
  }
  const blocked = ['169.254.169.254', '127.0.0.1', '0.0.0.0', 'localhost', '[::1]'];
  if (blocked.includes(feedUrl.hostname)) {
    throw new Error(`Blocked internal feed URL hostname: ${feedUrl.hostname}`);
  }

  const parsed = await parser.parseURL(feed.url);

  return (parsed.items ?? []).map((item) => ({
    title: item.title ?? 'Untitled',
    url: item.link ?? '',
    content: item.contentSnippet ?? item.content ?? null,
    author: item.creator ?? item.author ?? null,
    published_at: item.isoDate ?? item.pubDate ?? null,
    source_feed_id: feed.id,
    source_name: feed.name,
    source_tier: feed.source_tier,
  })).filter((item) => item.url !== '');
}

export function generateUrlHash(url: string): string {
  return createHash('md5').update(url).digest('hex');
}

export async function isArticleDuplicate(
  urlHash: string,
  supabase: SupabaseClient
): Promise<boolean> {
  const { count } = await supabase
    .from('articles')
    .select('id', { count: 'exact', head: true })
    .eq('url_hash', urlHash);

  return (count ?? 0) > 0;
}

export async function saveArticle(
  item: RssItem,
  feedId: string,
  supabase: SupabaseClient
): Promise<{ saved: boolean; urlHash: string; reason?: 'duplicate' | 'discarded' }> {
  const urlHash = generateUrlHash(item.url);

  const isDuplicate = await isArticleDuplicate(urlHash, supabase);
  if (isDuplicate) {
    return { saved: false, urlHash, reason: 'duplicate' };
  }

  if (shouldDiscardArticle(item.title, item.content)) {
    console.log('[rss] Discarded non-political:', item.title);
    return { saved: false, urlHash, reason: 'discarded' };
  }

  const article: ArticleInsert = {
    url: item.url,
    url_hash: urlHash,
    title: item.title,
    content: item.content,
    summary: null,
    author: item.author,
    published_at: item.published_at,
    source_feed_id: feedId,
    source_name: item.source_name,
    source_tier: item.source_tier,
    platform: 'rss',
    entity_mentions: [],
    dominant_themes: [],
    issue_categories: [],
    classifier_stage: 'unprocessed',
    classifier_confidence: null,
    model_used: null,
    processing_error: null,
    retry_count: 0,
    last_retry_at: null,
    metadata: {},
  };

  const { error } = await supabase.from('articles').insert(article);

  if (error) {
    // Unique constraint violation = duplicate, not a real error
    if (error.code === '23505') {
      return { saved: false, urlHash, reason: 'duplicate' };
    }
    throw error;
  }

  return { saved: true, urlHash };
}

export async function updateFeedStatus(
  feedId: string,
  success: boolean,
  supabase: SupabaseClient,
  errorMessage?: string
): Promise<void> {
  if (success) {
    await supabase
      .from('rss_feeds')
      .update({
        last_fetched_at: new Date().toISOString(),
        error_count: 0,
        last_error: null,
      })
      .eq('id', feedId);
  } else {
    // Increment error_count using current value
    const { data } = await supabase
      .from('rss_feeds')
      .select('error_count')
      .eq('id', feedId)
      .single();

    const newCount = (data?.error_count ?? 0) + 1;
    const update: Record<string, unknown> = {
      error_count: newCount,
      last_error: errorMessage ?? 'Unknown error',
    };

    // Record when circuit breaker first trips
    if (newCount >= 10 && (data?.error_count ?? 0) < 10) {
      update.circuit_breaker_tripped_at = new Date().toISOString();
    }

    await supabase
      .from('rss_feeds')
      .update(update)
      .eq('id', feedId);
  }
}
