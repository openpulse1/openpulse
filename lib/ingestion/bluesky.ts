import { WebSocket } from 'ws';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { classifyArticle } from '@/lib/ai/keyword-classifier';
import type {
  Entity,
  EntityMention,
  BlueskyFilterStats,
  SocialPostInsert,
} from '@/types';

// ============================================================
// Zod Schemas for External Data Validation
// ============================================================

const JetstreamMessageSchema = z.object({
  did: z.string(),
  time_us: z.number().optional(),
  kind: z.enum(['commit', 'identity', 'account']),
  commit: z.object({
    rev: z.string().optional(),
    operation: z.string(),
    collection: z.string(),
    rkey: z.string(),
    record: z.object({
      text: z.string().optional(),
      langs: z.array(z.string()).optional(),
    }).passthrough().optional(),
  }).passthrough().optional(),
});

const ProfileResponseSchema = z.object({
  handle: z.string().optional(),
  displayName: z.string().optional(),
  description: z.string().optional(),
});

// ============================================================
// SA Geographic Signals
// ============================================================

const SA_GEO_SIGNALS = [
  '.za',
  'south africa',
  'mzansi',
  'joburg',
  'johannesburg',
  'cape town',
  'pretoria',
  'durban',
  'soweto',
  'gqeberha',
  'eastern cape',
  'western cape',
  'gauteng',
  'kwazulu',
  'tshwane',
  'sandton',
  'ethekwini',
  'limpopo',
  'mpumalanga',
  'free state',
  'north west',
  'northern cape',
  'port elizabeth',
  'bloemfontein',
  'polokwane',
  'nelspruit',
  'pietermaritzburg',
];

// ============================================================
// SA Language Signals
// ============================================================

// Official SA language codes (BCP 47)
const SA_LANG_CODES = new Set([
  'en', 'af', 'zu', 'xh', 'st', 'tn', 'ts', 'ss', 'nr', 've', 'nso',
]);

// Common SA language marker words (for posts without lang tags)
const SA_LANG_MARKERS = [
  // Zulu
  'ngiyabonga', 'sawubona', 'yebo', 'umuntu', 'abantu', 'inkosi',
  'amandla', 'izwe', 'lethu', 'siyaya', 'haibo', 'eish',
  // Xhosa
  'molo', 'enkosi', 'umntu', 'ubuntu', 'madiba',
  // Sotho
  'dumela', 'ke a leboha', 'batho', 'motho',
  // Afrikaans
  'baie', 'dankie', 'goeie', 'mooi', 'lekker', 'braai', 'boerewors',
  'jislaaik', 'bliksem', 'fokof', 'voetsek', 'bakgat',
  // SA English slang
  'eskom', 'loadshedding', 'load shedding', 'braai', 'biltong',
  'rand', 'madiba', 'nkandla', 'luthuli',
];

const saLangMarkersPattern = new RegExp(
  `\\b(${SA_LANG_MARKERS.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`,
  'i'
);

// ============================================================
// Three-Stage SA Filter
// ============================================================

/**
 * Stage 1: Keyword filter — does the post mention any tracked entity?
 * Returns entity mentions if matched, empty array if no match.
 */
export function filterKeywords(
  text: string,
  entities: Entity[]
): EntityMention[] {
  return classifyArticle(null, null, text, entities);
}

/**
 * Stage 2: Geographic signal — does the post or author show SA connection?
 */
export function filterGeographic(
  text: string,
  authorHandle: string | null,
  authorDisplayName: string | null
): boolean {
  const searchText = [text, authorHandle, authorDisplayName]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  return SA_GEO_SIGNALS.some((signal) => searchText.includes(signal));
}

/**
 * Stage 3: Language signal — is the post in English or an SA language?
 */
export function filterLanguage(
  langs: string[] | undefined,
  text: string
): boolean {
  // Check explicit language tags first
  if (langs && langs.length > 0) {
    if (langs.some((lang) => SA_LANG_CODES.has(lang.split('-')[0].toLowerCase()))) {
      return true;
    }
  }

  // Many Bluesky posts omit lang tags — check for SA language markers in text
  if (saLangMarkersPattern.test(text)) {
    return true;
  }

  // If no lang tags and no markers, check if it looks like English
  // (basic heuristic: contains common English words)
  if (!langs || langs.length === 0) {
    const englishCheck = /\b(the|and|for|that|this|with|from|have|are|was|but|not|you|all|can|her|one|our|out)\b/i;
    return englishCheck.test(text);
  }

  return false;
}

// ============================================================
// DID-to-Handle Resolver
// ============================================================

interface ProfileInfo {
  handle: string;
  displayName: string | null;
  bio: string | null;
}

const PROFILE_API = 'https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile';

export async function resolveProfile(did: string): Promise<ProfileInfo | null> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);

    const response = await fetch(`${PROFILE_API}?actor=${encodeURIComponent(did)}`, {
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (!response.ok) return null;

    const parsed = ProfileResponseSchema.safeParse(await response.json());
    if (!parsed.success) return null;

    return {
      handle: parsed.data.handle ?? did,
      displayName: parsed.data.displayName ?? null,
      bio: parsed.data.description ?? null,
    };
  } catch {
    return null;
  }
}

// ============================================================
// Jetstream WebSocket Connection
// ============================================================

export interface FirehoseResult {
  posts: SocialPostInsert[];
  stats: BlueskyFilterStats;
}

const MAX_COLLECTED_POSTS = 500;
const MAX_RECONNECT_ATTEMPTS = 5;
const MAX_SEEN_IDS = 50000;
const MAX_CONTENT_LENGTH = 2000;

export async function connectToJetstream(
  entities: Entity[],
  durationMs: number = 55000
): Promise<FirehoseResult> {
  const stats: BlueskyFilterStats = {
    total_received: 0,
    stage1_keyword_passed: 0,
    stage2_geo_passed: 0,
    stage3_lang_passed: 0,
    posts_saved: 0,
  };

  const collectedPosts: SocialPostInsert[] = [];
  const seenIds = new Set<string>();

  return new Promise<FirehoseResult>((resolve) => {
    let ws: WebSocket | null = null;
    let reconnectAttempts = 0;
    let closed = false;

    function finish() {
      if (closed) return;
      closed = true;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
      console.log(
        `[bluesky] Firehose session complete. Stats: received=${stats.total_received}, ` +
        `kw=${stats.stage1_keyword_passed}, geo=${stats.stage2_geo_passed}, ` +
        `lang=${stats.stage3_lang_passed}, collected=${collectedPosts.length}`
      );
      resolve({ posts: collectedPosts, stats });
    }

    // Timer to close after duration
    const closeTimer = setTimeout(finish, durationMs);

    function connect() {
      if (closed) return;

      const url = 'wss://jetstream2.us-east.bsky.network/subscribe?wantedCollections=app.bsky.feed.post';
      ws = new WebSocket(url);

      ws.on('open', () => {
        console.log('[bluesky] Connected to Jetstream firehose');
        reconnectAttempts = 0;
      });

      ws.on('message', (data: Buffer) => {
        try {
          // Safety cap: stop collecting if we hit the limit
          if (collectedPosts.length >= MAX_COLLECTED_POSTS) return;

          const parsed = JetstreamMessageSchema.safeParse(JSON.parse(data.toString()));
          if (!parsed.success) return;
          const msg = parsed.data;

          // Only process new post creates
          if (
            msg.kind !== 'commit' ||
            !msg.commit ||
            msg.commit.operation !== 'create' ||
            msg.commit.collection !== 'app.bsky.feed.post' ||
            !msg.commit.record?.text
          ) {
            return;
          }

          stats.total_received++;

          const text = msg.commit.record.text;
          const langs = msg.commit.record.langs;
          const did = msg.did;
          const rkey = msg.commit.rkey;
          const platformId = `${did}/${rkey}`;

          // Deduplicate within this session (with size cap)
          if (seenIds.has(platformId)) return;
          if (seenIds.size < MAX_SEEN_IDS) {
            seenIds.add(platformId);
          }

          // === STAGE 1: Keyword filter ===
          const entityMentions = filterKeywords(text, entities);
          if (entityMentions.length === 0) return;
          stats.stage1_keyword_passed++;

          // === STAGE 2: Geographic signal (text-only pre-check) ===
          // Full geo filter runs after profile resolution in resolveProfiles().
          // Here we track stats but don't reject — SA political entity keywords
          // are strong enough signals to pass through to profile-based geo check.
          const geoPassedOnText = filterGeographic(text, null, null);
          if (geoPassedOnText) stats.stage2_geo_passed++;

          // === STAGE 3: Language signal ===
          if (!filterLanguage(langs, text)) return;
          stats.stage3_lang_passed++;

          // Build the post for saving
          const postUrl = `https://bsky.app/profile/${did}/post/${rkey}`;
          const postedAt = msg.time_us
            ? new Date(msg.time_us / 1000).toISOString()
            : new Date().toISOString();

          const post: SocialPostInsert = {
            platform: 'bluesky',
            platform_id: platformId,
            url: postUrl,
            content: text.slice(0, MAX_CONTENT_LENGTH),
            author_handle: did, // Will be resolved to handle later
            author_display_name: null,
            author_bio: null,
            author_location: null,
            engagement_metrics: {},
            entity_mentions: entityMentions,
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
          };

          collectedPosts.push(post);
        } catch {
          // Ignore unparseable messages
        }
      });

      ws.on('close', () => {
        if (closed) return;
        if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
          console.warn(`[bluesky] Max reconnect attempts (${MAX_RECONNECT_ATTEMPTS}) reached. Finishing.`);
          clearTimeout(closeTimer);
          finish();
          return;
        }
        const delay = Math.min(1000 * Math.pow(2, reconnectAttempts), 16000);
        reconnectAttempts++;
        console.log(`[bluesky] Disconnected. Reconnecting in ${delay}ms (attempt ${reconnectAttempts})`);
        setTimeout(connect, delay);
      });

      ws.on('error', (err: Error) => {
        console.error('[bluesky] WebSocket error:', err.message);
        // The 'close' event will fire after this, triggering reconnect
      });
    }

    connect();
  });
}

// ============================================================
// Profile Resolution (batch, best-effort)
// ============================================================

export async function resolveProfiles(
  posts: SocialPostInsert[]
): Promise<{ posts: SocialPostInsert[]; geoFiltered: number }> {
  let geoFiltered = 0;
  const resolved: SocialPostInsert[] = [];

  // Batch resolve, max 10 concurrent
  const CONCURRENCY = 10;
  const uniqueDids = [...new Set(posts.map((p) => p.author_handle!))];
  const profileCache = new Map<string, ProfileInfo | null>();

  for (let i = 0; i < uniqueDids.length; i += CONCURRENCY) {
    const batch = uniqueDids.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map((did) => resolveProfile(did)));
    batch.forEach((did, idx) => profileCache.set(did, results[idx]));
  }

  for (const post of posts) {
    const did = post.author_handle!;
    const profile = profileCache.get(did);

    if (profile) {
      post.author_handle = profile.handle;
      post.author_display_name = profile.displayName;
      post.author_bio = profile.bio;

      // Re-run geo filter with full profile data (content + handle + displayName + bio)
      const displayWithBio = [profile.displayName, profile.bio].filter(Boolean).join(' ') || null;
      const geoPass = filterGeographic(post.content, profile.handle, displayWithBio);

      if (!geoPass) {
        geoFiltered++;
        continue; // Drop posts that fail geo filter with full profile data
      }
    }
    // If profile resolution failed, keep the post (benefit of the doubt —
    // it already passed keyword + language filters)

    resolved.push(post);
  }

  return { posts: resolved, geoFiltered };
}

// ============================================================
// Database Persistence
// ============================================================

const DB_BATCH_SIZE = 50;

export async function saveBlueskyPosts(
  posts: SocialPostInsert[],
  supabase: SupabaseClient
): Promise<{ saved: number; duplicates: number; errors: number }> {
  let saved = 0;
  let duplicates = 0;
  let errors = 0;

  for (let i = 0; i < posts.length; i += DB_BATCH_SIZE) {
    const batch = posts.slice(i, i + DB_BATCH_SIZE);

    const { data, error } = await supabase
      .from('social_posts')
      .upsert(batch, {
        onConflict: 'platform,platform_id',
        ignoreDuplicates: true,
      })
      .select('id');

    if (error) {
      console.error('[bluesky] DB insert error:', error.message);
      errors += batch.length;
    } else {
      saved += data?.length ?? 0;
      duplicates += batch.length - (data?.length ?? 0);
    }
  }

  return { saved, duplicates, errors };
}
