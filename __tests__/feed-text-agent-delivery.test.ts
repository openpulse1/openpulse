import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeSupabase, type SynthArticle } from './agent-eval/harness';
import {
  installOfflineGuard, declareExpectedEgress, assertEgressAsDeclared, recordStubbedEgress,
} from './offline-guard';

// ---------------------------------------------------------------------------
// The whole path, unmocked except its two edges.
//
// A fact published only in <content:encoded> is carried by the real fetchFeed
// mapper, the real buildArticleRow, the real classifyArticleFields and the
// real agent context/prompt builders into a captured request. The HTTP
// transport and the Supabase client are stubbed because this runs offline;
// nothing between them is.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({
  response: { status: 200, body: Buffer.from(''), url: '', headers: {} as Record<string, string> },
  egress: [] as string[],
}));

vi.mock('@/lib/http/safe-remote-fetch', () => ({
  safeRemoteFetch: async (url: string) => { h.egress.push(url); return h.response; },
}));
vi.mock('@/lib/knowledge/search', async (io) => {
  const actual = await io<typeof import('@/lib/knowledge/search')>();
  return {
    ...actual,
    searchKnowledgeBaseHybrid: async () => ({
      results: [], sources: [], vectorAttempted: false,
      keywordFallbackUsed: false, sourceTitleFallbackUsed: false,
    }),
    searchPmgContent: async () => [],
  };
});
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async (q: string) => q }));

import { fetchFeed, buildArticleRow, generateUrlHash } from '@/lib/ingestion/rss';
import { classifyArticleFields } from '@/lib/ai/keyword-classifier';
import { buildAgentContext, ARTICLE_EXCERPT_MAX_CHARS } from '@/lib/ai/agent-context';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';
import type { RssFeed, Entity } from '@/types';

const feed = {
  id: '00000000-0000-0000-0000-000000000042',
  name: 'Test publisher', url: 'https://publisher.example/rss',
  source_tier: 1, active: true, error_count: 0,
} as unknown as RssFeed;

const ENTITIES: Entity[] = [
  { id: 'ent-anc', name: 'ANC', keywords: ['ANC', 'African National Congress'] },
] as unknown as Entity[];

const NOW = Date.parse('2026-09-05T12:00:00.000Z');

/** Present in <content:encoded> and nowhere else in the feed item. */
const ENCODED_ONLY_FACT = 'Vaalkop reservoir stood at 41,7%';
const TEASER = 'A briefing was held on Friday.';

const FEED_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"
     xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel><title>Test wire</title>
  <item>
    <title>Council briefing on the water plan</title>
    <link>https://publisher.example/water-plan</link>
    <dc:creator><![CDATA[A Reporter]]></dc:creator>
    <pubDate>Sat, 05 Sep 2026 09:00:00 +0000</pubDate>
    <description>${TEASER}</description>
    <content:encoded><![CDATA[<p>The municipal manager told councillors that the ${ENCODED_ONLY_FACT} on Friday, and that ANC councillors had asked for a written plan.</p>
<p>Work in Mpumalanga starts next month, the department said.</p>
<script src="https://cdn.example/player.js"></script>]]></content:encoded>
  </item>
</channel></rss>`;

beforeEach(async () => {
  h.response = {
    status: 200, body: Buffer.from(FEED_XML, 'utf8'),
    url: feed.url, headers: { 'content-type': 'application/rss+xml' },
  };
  await installOfflineGuard();
  h.egress = [];
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  for (const url of h.egress) recordStubbedEgress(`safeRemoteFetch:${url}`);
  // Compared against the number the test DECLARED, never against itself.
  assertEgressAsDeclared();
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

/** Runs the real ingestion path and hands the resulting ROW to the agent. */
async function ingestThenAsk(query = 'What is the ANC saying about water?') {
  const [item] = await fetchFeed(feed);
  const classification = classifyArticleFields(item!.title, null, item!.content, ENTITIES);
  const row = buildArticleRow(item!, feed.id, generateUrlHash(item!.url), classification);

  const article = {
    id: 'article-1',
    title: row.title,
    content: row.content,
    summary: row.summary,
    source_name: row.source_name,
    platform: row.platform,
    published_at: row.published_at,
    created_at: new Date(NOW - 3 * 3_600_000).toISOString(),
    url: row.url,
    issue_categories: row.issue_categories,
    dominant_themes: row.dominant_themes,
    entity_mentions: row.entity_mentions,
    province_tags: row.province_tags,
    ev: 'ENC-1',
  } as unknown as SynthArticle;

  const { client } = makeSupabase({
    articles: [article],
    entities: [{ id: 'ent-anc', name: 'ANC' }],
  });
  const context = await buildAgentContext('client-1', query, client as never);
  return { item: item!, row, classification, context, prompt: buildSystemPrompt(context, [], 'query') };
}

describe('encoded-only reporting reaches the agent request', () => {
  it('the fact is absent from the teaser and present in the stored row', async () => {
    declareExpectedEgress(1);
    const { item, row } = await ingestThenAsk();
    expect(item.content).toContain(ENCODED_ONLY_FACT);
    expect(item.content).not.toContain(TEASER);
    expect(row.content).toContain(ENCODED_ONLY_FACT);
    // Storage policy unchanged: no summary is written, so the agent's
    // summary-first excerpt path cannot prefer a teaser over this body.
    expect(row.summary).toBeNull();
  });

  it('the fact survives into the captured agent request, as an excerpt', async () => {
    declareExpectedEgress(1);
    const { prompt } = await ingestThenAsk();

    expect(prompt).toContain(ENCODED_ONLY_FACT);

    // It arrives on an excerpt line, not smuggled in as a title or a claim.
    const line = prompt.split('\n').find((l) => l.includes(ENCODED_ONLY_FACT));
    expect(line).toBeDefined();
    expect(line!.startsWith('  excerpt: "')).toBe(true);

    // And the request still tells the model what an excerpt is.
    expect(prompt).toContain('An excerpt field is a bounded extract of text ALREADY STORED from the source feed');
    expect(prompt).toContain('Never describe it as the full article');
  });

  it('stays inside the existing excerpt cap — the cap is not widened', async () => {
    declareExpectedEgress(1);
    const { prompt, context } = await ingestThenAsk();
    const article = context.top_articles[0]!;
    expect(article.excerpt!.length).toBeLessThanOrEqual(ARTICLE_EXCERPT_MAX_CHARS);

    const line = prompt.split('\n').find((l) => l.startsWith('  excerpt: "'))!;
    const rendered = /^ {2}excerpt: "([\s\S]*)"(?: \[truncated\])?$/.exec(line)![1]!;
    expect(rendered.length).toBeLessThanOrEqual(ARTICLE_EXCERPT_MAX_CHARS);
  });

  it('the recovered entity and province reach the context', async () => {
    declareExpectedEgress(1);
    const { classification, context } = await ingestThenAsk();
    expect(classification.entity_mentions.map((m) => m.entity_id)).toContain('ent-anc');
    expect(classification.province_tags).toContain('mpumalanga');
    expect(context.top_articles[0]!.entity_names).toContain('ANC');
  });

  it('negative control: with only the teaser stored, the fact never appears', async () => {
    declareExpectedEgress(0);
    // The same article as the OLD mapper would have stored it.
    const article = {
      id: 'article-1', title: 'Council briefing on the water plan',
      content: TEASER, summary: null,
      source_name: 'Test publisher', platform: 'rss',
      published_at: '2026-09-05T09:00:00.000Z',
      created_at: new Date(NOW - 3 * 3_600_000).toISOString(),
      url: 'https://publisher.example/water-plan',
      issue_categories: [], dominant_themes: [],
      entity_mentions: [{ entity_id: 'ent-anc' }], province_tags: [],
      ev: 'OLD-1',
    } as unknown as SynthArticle;

    const { client } = makeSupabase({ articles: [article], entities: [{ id: 'ent-anc', name: 'ANC' }] });
    const context = await buildAgentContext('client-1', 'What is the ANC saying about water?', client as never);
    const prompt = buildSystemPrompt(context, [], 'query');

    expect(prompt).not.toContain(ENCODED_ONLY_FACT);
    expect(prompt).toContain(TEASER);
  });
});
