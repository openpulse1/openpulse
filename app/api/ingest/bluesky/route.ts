import { CRON_JOB_KEYS } from '@/lib/cron/execution';
import { NextRequest, NextResponse } from 'next/server';
import { createHash } from 'node:crypto';
import { WebSocket } from 'ws';
import { scheduledWork } from '@/lib/cron/scheduled-work';
import { loadEntities, classifyArticle } from '@/lib/ai/keyword-classifier';
import { checkRateLimit, getClientIp } from '@/lib/redis/rate-limit';
import { verifyCronSecret } from '@/lib/auth/cron';
import type { SocialPostInsert } from '@/types';
import { publicErrorResponse } from '@/lib/http/public-error';

export const maxDuration = 300;

const COLLECTION_DURATION_MS = 60_000; // collect for exactly 60s
const MAX_COLLECTED = 500;
const JETSTREAM_URL = 'wss://jetstream2.us-east.bsky.network/subscribe?wantedCollections=app.bsky.feed.post';

// SA-relevance pre-filter terms — checked before keyword classifier and before any DB insert
const SA_POLITICAL_TERMS = [
  'anc', 'da ', 'democratic alliance', 'eff ', 'economic freedom',
  'mk party', 'mkhonto', 'ukhonto', 'ramaphosa', 'malema',
  'steenhuisen', 'zuma', 'saps', 'parliament', 'south africa',
  'south african', 'lge ', 'local government election',
  'mchunu', 'mkhwanazi', 'madlanga', 'eskom', 'load shedding',
  'load-shedding', 'gnu ', 'government of national unity',
  'joburg', 'johannesburg', 'tshwane', 'pretoria', 'cape town',
  'durban', 'gqeberha', 'port elizabeth', 'gauteng', 'kwazulu',
  'western cape', 'eastern cape', 'limpopo', 'mpumalanga',
  'minister', 'premier', 'mayor', 'municipality', 'metro',
  'ward', 'councillor', 'iec ', 'election',
];

function isSARelevant(text: string): boolean {
  const lower = text.toLowerCase();
  return SA_POLITICAL_TERMS.some((term) => lower.includes(term));
}

interface CollectionResult {
  posts: SocialPostInsert[];
  collected: number;
  matched: number;
  streamHealthy: boolean;
}

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { allowed } = await checkRateLimit(
    getClientIp(request),
    'ingest-bluesky',
    { failureMode: 'open' }
  );
  if (!allowed) {
    return NextResponse.json({ error: 'Rate limit exceeded' }, { status: 429 });
  }

  const startTime = Date.now();

  try {
    return scheduledWork(CRON_JOB_KEYS.bluesky, 86400, async (supabase, deadline) => {
    const entities = await loadEntities(supabase);
    if (entities.length === 0) {
      return NextResponse.json({ error: 'No active entities found' }, { status: 500 });
    }

    // Bounded collection: connect, collect for 60s, then forcibly close
    const result = await collectPosts(entities);

    // Defensive SA-content gate before any database insert.
    // Filters out anything that slipped through the stream-side filter.
    const gatedPosts = result.posts.filter((post) => {
      const text = (post.content ?? '').toLowerCase();
      return SA_POLITICAL_TERMS.some((t) => text.includes(t));
    });

    // Save matched posts to social_posts
    console.log(`[bluesky] Collected ${result.collected} posts, ${result.matched} matched SA filter, ${gatedPosts.length} after defensive gate`);
    let saved = 0;
    const errors: string[] = [];
    if (gatedPosts.length > 0) {
      const BATCH = 50;
      for (let i = 0; i < gatedPosts.length; i += BATCH) {
        const batch = gatedPosts.slice(i, i + BATCH);
        console.log(`[bluesky] Inserting batch of ${batch.length} posts`);
        const { data, error } = await supabase
          .from('social_posts')
          .upsert(batch, { onConflict: 'platform,platform_id', ignoreDuplicates: true })
          .select('id');
        if (error) {
          console.error('[bluesky] Upsert error:', error.message);
          errors.push('POST_UPSERT_FAILED');
        } else {
          saved += data?.length ?? 0;
          console.log(`[bluesky] Batch saved: ${data?.length ?? 0} posts`);
        }
      }
    }

    // Also save matched posts as articles for the intelligence feed
    let articlesSaved = 0;
    for (const post of gatedPosts.slice(0, 50)) {
      if (Date.now() >= deadline) { errors.push('JOB_DEADLINE'); break; }
      try {
        const urlHash = createHash('sha256').update(post.url ?? '').digest('hex');
        const { data: inserted, error: articleErr } = await supabase
          .from('articles')
          .upsert({
            url: post.url ?? '',
            url_hash: urlHash,
            title: (post.content ?? '').slice(0, 120),
            content: post.content ?? '',
            source_name: 'Bluesky',
            platform: 'bluesky',
            published_at: post.posted_at ?? new Date().toISOString(),
            entity_mentions: post.entity_mentions ?? [],
            metadata: { platform: 'bluesky', author: post.author_handle },
            classifier_stage: 'keyword',
            classifier_confidence: 0.3,
            model_used: 'keyword-v1',
            dominant_themes: [],
            issue_categories: [],
            processing_error: null,
            retry_count: 0,
          }, { onConflict: 'url_hash', ignoreDuplicates: true }).select('id');
        if (!articleErr) articlesSaved += inserted?.length ?? 0;
        else errors.push('ARTICLE_UPSERT_FAILED');
      } catch {
        errors.push('ARTICLE_UPSERT_FAILED');
      }
    }
    console.log(`[bluesky] Articles saved: ${articlesSaved}`);

    return NextResponse.json({
      success: errors.length === 0 && result.streamHealthy,
      health: errors.length === 0 && result.streamHealthy ? 'healthy' : 'degraded',
      collected: result.collected,
      matched: result.matched,
      saved,
      articles_saved: articlesSaved,
      errors: errors.length > 0 ? errors : undefined,
      duration_ms: Date.now() - startTime,
    });
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    console.error('[bluesky] Route error:', message);
    return publicErrorResponse({
      scope: 'ingest/bluesky',
      code: 'BLUESKY_INGEST_FAILED',
      cause: err,
    });
  }
}

function collectPosts(entities: Awaited<ReturnType<typeof loadEntities>>): Promise<CollectionResult> {
  return new Promise((resolve) => {
    const posts: SocialPostInsert[] = [];
    let collected = 0;
    let matched = 0;
    let ws: WebSocket | null = null;
    let opened = false;
    let completed = false;

    // Hard cutoff: forcibly close and return after COLLECTION_DURATION_MS
    const timer = setTimeout(() => {
      completed = true;
      if (ws) {
        try { ws.terminate(); } catch { /* ignore */ }
      }
      resolve({ posts, collected, matched, streamHealthy: opened && completed });
    }, COLLECTION_DURATION_MS);

    try {
      ws = new WebSocket(JETSTREAM_URL);

      ws.on('open', () => {
        opened = true;
        console.log('[bluesky] Connected to Jetstream, collecting for 60s');
      });

      ws.on('message', (data: Buffer) => {
        try {
          const msg = JSON.parse(data.toString());

          // Only process new post creates with text
          if (
            msg.kind !== 'commit' ||
            !msg.commit ||
            msg.commit.operation !== 'create' ||
            msg.commit.collection !== 'app.bsky.feed.post' ||
            !msg.commit.record?.text
          ) {
            return;
          }

          const text: string = msg.commit.record.text;
          collected++;

          // SA-relevance pre-filter
          if (!isSARelevant(text)) return;

          // Keyword classifier — match against tracked entities
          const mentions = classifyArticle(null, null, text, entities);
          if (mentions.length === 0) return;

          matched++;
          if (posts.length >= MAX_COLLECTED) return;

          const did: string = msg.did;
          const rkey: string = msg.commit.rkey;
          const platformId = `${did}/${rkey}`;
          const postUrl = `https://bsky.app/profile/${did}/post/${rkey}`;
          const postedAt = msg.time_us
            ? new Date(msg.time_us / 1000).toISOString()
            : new Date().toISOString();

          posts.push({
            platform: 'bluesky',
            platform_id: platformId,
            url: postUrl,
            content: text.slice(0, 2000),
            author_handle: did,
            author_display_name: null,
            author_bio: null,
            author_location: null,
            engagement_metrics: {},
            entity_mentions: mentions,
            dominant_themes: [],
            issue_categories: [],
            classifier_stage: 'keyword',
            classifier_confidence: 0.3,
            model_used: 'keyword-v1',
            processing_error: null,
            retry_count: 0,
            last_retry_at: null,
            metadata: {},
            posted_at: postedAt,
          });
        } catch {
          // ignore unparseable messages
        }
      });

      ws.on('error', (err: Error) => {
        console.error('[bluesky] WebSocket error:', err.message);
        clearTimeout(timer);
        if (ws) { try { ws.terminate(); } catch { /* ignore */ } }
        resolve({ posts, collected, matched, streamHealthy: opened && completed });
      });

      ws.on('close', () => {
        // If close fires before timer (server-side disconnect), resolve with what we have
        clearTimeout(timer);
        resolve({ posts, collected, matched, streamHealthy: opened && completed });
      });
    } catch (err) {
      clearTimeout(timer);
      console.error('[bluesky] Connection failed:', err instanceof Error ? err.message : err);
      resolve({ posts, collected, matched, streamHealthy: opened && completed });
    }
  });
}
