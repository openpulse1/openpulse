import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { installNetworkTrap, makeSupabase, networkAttempts, type Corpus, type SynthArticle, type Ev } from './agent-eval/harness';

// Route-level boundaries for addressed requests and recipient-looking names.

const h = vi.hoisted(() => ({
  client: null as unknown,
  sessions: new Map<string, Array<{ role: string; content: string }>>(),
  events: [] as string[],
  sessionReads: [] as Array<Record<string, string>>,
  chunks: [] as Array<{ content: string; source: string }>,
  kbQueries: [] as Array<{ query: string; keywords: string | undefined }>,
  extracts: [] as string[],
  inputs: [] as Array<{ system: string; user: string }>,
  articleQueries: [] as Array<{ terms: string[]; ids: string[] }>,
  /** Every article the context selected, in order: the defect this file
   *  records is visible in what is SELECTED and delivered, not only in the
   *  queries' wording. */
  selectedArticles: [] as Array<{ url: string | null | undefined; title: string }>,
  /** What the mocked extractor returns, or null for its documented degraded
   *  path: the whole question, simplified. */
  keywords: null as ((question: string) => string) | null,
}));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.client }));
vi.mock('@/lib/auth/get-client', () => ({
  getCurrentClientOrThrow: async () => ({ id: 'client-1', userId: 'user-1', plan: 'tier2' }),
  handleAuthError: () => new Response('Unauthorized', { status: 401 }),
}));
vi.mock('@/lib/redis/paid-usage-guard', () => ({
  acquirePaidUsage: async () => { h.events.push('lease'); return { ok: true, token: 'offline' }; },
  releasePaidUsage: async () => { h.events.push('release'); },
}));
vi.mock('@/lib/knowledge/search', async (original) => ({
  ...await original<typeof import('@/lib/knowledge/search')>(),
  searchKnowledgeBaseHybrid: async (query: string, limit: number, keywords?: string) => {
    h.kbQueries.push({ query, keywords });
    return {
      results: h.chunks.slice(0, limit).map((c) => ({ content: c.content, source: c.source, source_type: 'manifesto', section: undefined })),
      sources: [...new Set(h.chunks.map((c) => c.source))],
      vectorAttempted: false, keywordFallbackUsed: true, sourceTitleFallbackUsed: false,
    };
  },
  searchPmgContent: async () => [],
}));
// The extractor is a provider call, so its output is mocked. `null` is its own
// documented degraded path (simplifyQuestion), which is what production falls
// back to whenever the call fails or returns nothing; the other outputs are
// shapes a model may return. None of this establishes what the live extractor
// returns for these questions.
vi.mock('@/lib/knowledge/extract-keywords', () => ({
  extractKeywords: async (q: string) => {
    h.extracts.push(q);
    return h.keywords?.(q) ?? q.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  },
}));
vi.mock('@/lib/ai/agent-context', async (original) => {
  const actual = await original<typeof import('@/lib/ai/agent-context')>();
  return {
    ...actual,
    buildAgentContext: async (...args: Parameters<typeof actual.buildAgentContext>) => {
      const context = await actual.buildAgentContext(...args);
      h.selectedArticles = context.top_articles.map((a) => ({ url: a.url, title: a.title }));
      return context;
    },
    appendAgentSession: async () => ({ ok: true, stored: 2, created: true, duplicate: false }),
    updateClientPreferences: async () => {},
  };
});
vi.mock('@/lib/ai/agent-data-lifecycle', () => ({ persistGroundedMemories: async () => {} }));
vi.mock('@/lib/ai/pulse-provider', () => ({
  generatePulseAnswer: async (system: string, user: string) => {
    h.inputs.push({ system, user });
    return { text: 'Stub.', model: 'offline', tokensUsed: 1 };
  },
}));

import { POST } from '@/app/api/agent/chat/route';
import { FINAL_INPUT_TOKEN_BUDGET } from '@/lib/ai/agent-prompt';

const NOW = Date.parse('2026-05-20T09:00:00Z');
const hoursAgo = (n: number) => new Date(NOW - n * 3_600_000).toISOString();

function article(o: Partial<SynthArticle> & { id: string; title: string }): SynthArticle {
  return {
    ev: o.id as Ev, summary: null, content: null, source_name: 'Metro Wire', platform: 'rss',
    published_at: hoursAgo(2), created_at: hoursAgo(2), url: `https://wire.example/${o.id}`,
    province_tags: [], issue_categories: [], dominant_themes: [], entity_mentions: [],
    ...o,
  } as SynthArticle;
}

/** Newer, unrelated reporting: enough that the recency leg cannot reach any
 *  target on its own. */
const FILLERS = Array.from({ length: 60 }, (_, i) => article({
  id: `filler-${i}`,
  title: `Provincial briefing ${i}`,
  source_name: 'Filler Daily',
  content: `Treasury officials briefed reporters on the provincial outlook ${i}. `
    + 'Departments were told to expect tighter ceilings over the coming term.',
  published_at: hoursAgo(1 + i * 0.5), created_at: hoursAgo(1 + i * 0.5),
}));

function recordArticleQuery(query: unknown) {
  const builder = query as Record<string, (...args: unknown[]) => unknown>;
  const record = { terms: [] as string[], ids: [] as string[] };
  h.articleQueries.push(record);
  const or = builder.or!.bind(builder);
  builder.or = (expression: unknown) => {
    record.terms.push(/\*([^*]+)\*/.exec(String(expression))?.[1] ?? '?');
    or(expression);
    return builder;
  };
  const then = builder.then!.bind(builder);
  builder.then = (resolve: unknown, reject: unknown) =>
    then((value: { data?: Array<{ id: string }> }) => {
      record.ids = (value.data ?? []).map((row) => row.id);
      return (resolve as (v: unknown) => unknown)(value);
    }, reject);
  return builder;
}

const CORPUS = FILLERS;

function database(articles: SynthArticle[] = CORPUS) {
  const { client } = makeSupabase({ articles, entities: [] } as Corpus);
  h.client = {
    ...client,
    from(table: string) {
      if (table === 'agent_sessions') {
        const filters: Record<string, string> = {};
        const query = {
          select: () => query,
          eq: (key: string, value: string) => { filters[key] = value; return query; },
          abortSignal: () => query,
          maybeSingle: async () => {
            h.sessionReads.push({ ...filters });
            const messages = h.sessions.get(`${filters.client_id}|${filters.session_id}`);
            return { data: messages ? { messages: structuredClone(messages) } : null, error: null };
          },
        };
        return query;
      }
      if (table === 'client_preferences') {
        const query = { select: () => query, eq: () => query, single: async () => ({ data: null, error: null }) };
        return query;
      }
      if (table === 'articles') return recordArticleQuery(client.from(table));
      return client.from(table);
    },
  };
}

beforeEach(() => {
  installNetworkTrap();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  for (const method of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  h.sessions.clear(); h.chunks = []; h.keywords = null;
  database();
});
afterEach(() => {
  expect(networkAttempts()).toEqual([]);
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

type SseEvent = { type: string; text?: string; tokens_used?: number };

async function send(message: string, extra: Record<string, unknown> = {}) {
  h.inputs = []; h.kbQueries = []; h.extracts = []; h.events = []; h.sessionReads = []; h.articleQueries = [];
  h.selectedArticles = [];
  const res = await POST(new NextRequest('https://app.test/api/agent/chat', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message, request_type: 'query', ...extra }),
  }));
  const body = await res.text();
  const events: SseEvent[] = body.split('\n\n')
    .filter((block) => block.startsWith('data: '))
    .map((block) => JSON.parse(block.slice('data: '.length)) as SseEvent);
  return { status: res.status, events };
}

const deliveredText = (events: SseEvent[]) => events.filter((e) => e.type === 'text').map((e) => e.text).join('');

async function ask(message: string, extra: Record<string, unknown> = {}) {
  const { status, events } = await send(message, extra);
  expect(status).toBe(200);
  expect(deliveredText(events)).toBe('Stub.');
  expect(h.inputs).toHaveLength(1);
  expect(h.extracts).toHaveLength(1);
  expect(h.kbQueries).toHaveLength(1);
  const input = h.inputs[0]!;
  expect(Math.ceil(input.system.length / 4) + Math.ceil(input.user.length / 4)).toBeLessThanOrEqual(FINAL_INPUT_TOKEN_BUDGET);
  return input;
}

type Passage = { url: string; source: string; date: string; excerpt: string };

function deliveredPassages(system: string): Passage[] {
  const lines = system.split('\n');
  const out: Passage[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.startsWith('- title: ')) continue;
    const excerpt = lines[i + 1]?.startsWith('  excerpt: "') ? lines[i + 1]!.trim() : '';
    if (!excerpt) continue;
    out.push({
      url: /; url: (\S+)/.exec(line)?.[1] ?? '(none)',
      source: /source_name: ([^;]+)/.exec(line)?.[1] ?? '(none)',
      date: /date: ([^;]+)/.exec(line)?.[1] ?? '(none)',
      excerpt,
    });
  }
  return out;
}

const urlOf = (a: SynthArticle) => `https://wire.example/${a.id}`;
const byUrl = (a: Passage, b: Passage) => a.url.localeCompare(b.url);
const passagesFor = (system: string, articles: SynthArticle[]) => {
  const wanted = new Set(articles.map(urlOf));
  return deliveredPassages(system).filter((p) => wanted.has(p.url)).sort(byUrl);
};
const relevanceQueries = () => h.articleQueries.filter((q) => q.terms.length > 0);
const queryOf = () => h.kbQueries[0]!.query;

/** One record about the subject the request names, and fourteen newer records
 *  about OTHER subjects that share every word except the name's first one. The
 *  named record is older, so it wins a place only while the query still
 *  carries the word that identifies it. */
function namedCorpus(name: string, stem: string) {
  const target = article({
    id: 'named-target', title: name,
    content: `${name}: the named organisation confirmed the decision at its Tuesday meeting. `
      + 'The final vote was seventeen to three.',
    published_at: hoursAgo(44), created_at: hoursAgo(44),
  });
  const decoys = Array.from({ length: 14 }, (_, i) => article({
    id: `other-subject-${i}`, title: `${stem} bulletin ${i}`,
    content: `${stem}: this report concerns another organisation. `
      + 'Its committee postponed the decision to November.',
    published_at: hoursAgo(32 + i * 0.5), created_at: hoursAgo(32 + i * 0.5),
  }));
  database([target, ...decoys, ...FILLERS]);
  return { target, decoys };
}

const selectedUrls = () => h.selectedArticles.map((a) => a.url);


type RequestCase = { label: string; question: string; keywords: string | null; name: string; stem: string; terms: string[] };
const water = { name: 'Soweto water repairs', stem: 'Alexandra water repairs', terms: ['soweto', 'water', 'repairs'] };
const cases: RequestCase[] = [
  { ...water, label: 'news for us, degraded', question: 'Any news for us about the Soweto water repairs?', keywords: null },
  { ...water, label: 'updates for me, empty', question: 'Any updates for me on the Soweto water repairs?', keywords: '' },
  { ...water, label: 'news for me, clean', question: 'Any news for me on the Soweto water repairs?', keywords: 'Soweto water repairs' },
  { ...water, label: 'invented keyword framing', question: 'Any news for us about the Soweto water repairs?', keywords: 'latest news Soweto water repairs' },
  { ...water, label: 'upper-case extraction', question: 'ANY UPDATES FOR US ON THE SOWETO WATER REPAIRS?', keywords: 'SOWETO WATER REPAIRS' },
  { ...water, label: 'lowercase request', question: 'any news for me about the soweto water repairs?', keywords: null },
  { ...water, label: 'possessive handover', question: 'Any updates for us on our Soweto water repairs?', keywords: null },
  { ...water, label: 'ordinary command', question: 'Give us the latest on the Soweto water repairs.', keywords: null },
  ...['Us Against the World funding', 'Me Against the World screening', 'Beyond Zero funding', 'Think Tank funding', 'News Update Africa closure'].map((name): RequestCase => ({
    name, stem: name.startsWith('Us') || name.startsWith('Me') ? name.replace(/^(Us|Me) Against/, 'Around') : name.replace(/^\w+/, 'Other'),
    label: `addressed request keeps ${name}`, question: `Any updates for us about the ${name}?`, keywords: null,
    terms: name.toLowerCase().split(' ').filter((word) => word.length >= 4),
  })),
  ...['News For Us Africa funding', 'News For Us Against the World funding'].flatMap((name): RequestCase[] => [
    { name, stem: name.replace(/^News/, 'Other'), label: `bare ${name}`, question: name, keywords: null, terms: name.toLowerCase().split(' ').filter((word) => word.length >= 4) },
    { name, stem: name.replace(/^News/, 'Other'), label: `determiner before ${name}`, question: `the ${name}`, keywords: null, terms: name.toLowerCase().split(' ').filter((word) => word.length >= 4) },
    { name, stem: name.replace(/^News/, 'Other'), label: `framed ${name}`, question: `What is happening with the ${name}?`, keywords: '', terms: name.toLowerCase().split(' ').filter((word) => word.length >= 4) },
  ]),
  { name: 'News For Us About the World funding', stem: 'Other World funding', label: 'the is not an any request', question: 'the News For Us About the World funding', keywords: null, terms: ['news', 'world', 'funding'] },
  { name: 'Any News For Us About Beyond the World funding', stem: 'Other World funding', label: 'topic meets a name before the determiner', question: 'Any News For Us About Beyond the World funding', keywords: null, terms: ['news', 'beyond', 'world', 'funding'] },
  { name: 'Any News For Us About Africa funding', stem: 'Other Africa funding', label: 'topic without determiner', question: 'Any News For Us About Africa funding', keywords: null, terms: ['news', 'africa', 'funding'] },
  { name: 'Any News For Us Africa funding', stem: 'Other Africa funding', label: 'no phrase handover', question: 'Any News For Us Africa funding', keywords: null, terms: ['news', 'africa', 'funding'] },
  { name: 'Any News With Us About the World funding', stem: 'Other World funding', label: 'for is required even before a topic phrase', question: 'Any News With Us About the World funding', keywords: null, terms: ['news', 'world', 'funding'] },
  { name: 'Any News With Us Against the World funding', stem: 'Around the World funding', label: 'with is not for', question: 'Any News With Us Against the World funding', keywords: null, terms: ['news', 'against', 'world', 'funding'] },
  { name: 'Any Bulletin For Us Against the World funding', stem: 'Around the World funding', label: 'nonframing noun', question: 'Any Bulletin For Us Against the World funding', keywords: null, terms: ['bulletin', 'against', 'world', 'funding'] },
  { name: 'Any News For Africa Against the World funding', stem: 'Around the World funding', label: 'nonrecipient', question: 'Any News For Africa Against the World funding', keywords: null, terms: ['news', 'africa', 'against', 'world', 'funding'] },
  { name: 'Us Against the World funding', stem: 'Around the World funding', label: 'request does not address the subject us', question: 'What is happening with Us Against the World funding?', keywords: null, terms: ['against', 'world', 'funding'] },
  ...['Any News For Us Against the World funding', 'Any News For Me Around the World screening', 'Any News For Us the World funding'].map((name): RequestCase => ({
    name, stem: name.replace('News', 'Other'), label: `recipient-looking name: ${name}`, question: name, keywords: null,
    terms: name.toLowerCase().split(' ').filter((word) => word.length >= 4),
  })),
  { name: 'Me Against the World screening', stem: 'Around the World screening', label: 'bare determiner name', question: 'the Me Against the World screening', keywords: null, terms: ['against', 'world', 'screening'] },
];

describe('addressed request openings preserve their subjects', () => {
  it.each(cases)('$label', async (c) => {
    const { target, decoys } = namedCorpus(c.name, c.stem);
    h.keywords = c.keywords === null ? null : () => c.keywords!;
    const { system } = await ask(c.question);
    expect(h.extracts).toEqual([c.question]);
    expect(queryOf()).toBe(c.question);
    expect(h.events).toEqual(['lease', 'release']);
    expect(relevanceQueries().map((q) => q.terms)).toEqual([c.terms]);
    expect(relevanceQueries()[0]?.ids).toEqual([target.id]);
    expect(selectedUrls()).toContain(urlOf(target));
    expect(passagesFor(system, [target])).toHaveLength(1);
    expect(passagesFor(system, [target])[0]?.excerpt).toContain('seventeen to three');
    expect(passagesFor(system, decoys)).toEqual([]);
  });
});
