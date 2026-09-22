import { expect, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { installNetworkTrap, makeSupabase, networkAttempts, type Corpus, type SynthArticle, type Ev } from './harness';
import { POST } from '@/app/api/agent/chat/route';
import { FINAL_INPUT_TOKEN_BUDGET } from '@/lib/ai/agent-prompt';

// ---------------------------------------------------------------------------
// Shared fixture and route plumbing for the named-subject retrieval files.
//
// This module holds ONLY what was byte-identical in every one of them: corpus
// construction, the recording Supabase double, the real-route call, and the
// readers that turn a delivered system prompt back into passages.
//
// It deliberately does NOT hold the `vi.mock` calls. Which boundary is real
// and which is stubbed is the thing those files are asserting about, so it
// stays written out in each of them, where a reader sees it. Each file also
// keeps its own `h` state, its own corpora and its own assertions; this module
// is passed that state rather than owning any.
// ---------------------------------------------------------------------------

/** The recorded state a test file hoists and this module reads and writes. */
export type RetrievalState = {
  client: unknown;
  sessions: Map<string, Array<{ role: string; content: string }>>;
  events: string[];
  sessionReads: Array<Record<string, string>>;
  chunks: Array<{ content: string; source: string }>;
  kbQueries: Array<{ query: string; keywords: string | undefined }>;
  extracts: string[];
  inputs: Array<{ system: string; user: string }>;
  articleQueries: Array<{ terms: string[]; ids: string[] }>;
  selectedArticles: Array<{ url: string | null | undefined; title: string }>;
  keywords: ((question: string) => string) | null;
};

export const NOW = Date.parse('2026-05-20T09:00:00Z');
export const hoursAgo = (n: number) => new Date(NOW - n * 3_600_000).toISOString();

export function article(o: Partial<SynthArticle> & { id: string; title: string }): SynthArticle {
  return {
    ev: o.id as Ev, summary: null, content: null, source_name: 'Metro Wire', platform: 'rss',
    published_at: hoursAgo(2), created_at: hoursAgo(2), url: `https://wire.example/${o.id}`,
    province_tags: [], issue_categories: [], dominant_themes: [], entity_mentions: [],
    ...o,
  } as SynthArticle;
}

/** Newer, unrelated reporting: enough that the recency leg cannot reach any
 *  target on its own. */
export const FILLERS = Array.from({ length: 60 }, (_, i) => article({
  id: `filler-${i}`,
  title: `Provincial briefing ${i}`,
  source_name: 'Filler Daily',
  content: `Treasury officials briefed reporters on the provincial outlook ${i}. `
    + 'Departments were told to expect tighter ceilings over the coming term.',
  published_at: hoursAgo(1 + i * 0.5), created_at: hoursAgo(1 + i * 0.5),
}));

export const urlOf = (a: SynthArticle) => `https://wire.example/${a.id}`;

export type SseEvent = { type: string; text?: string; tokens_used?: number };
export type Passage = { url: string; source: string; date: string; excerpt: string };

export function deliveredPassages(system: string): Passage[] {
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

const byUrl = (a: Passage, b: Passage) => a.url.localeCompare(b.url);

/** Records the terms and the returned ids of every articles query. */
function recordArticleQuery(h: RetrievalState, query: unknown) {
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

function databaseFor(h: RetrievalState, articles: SynthArticle[] = FILLERS) {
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
      if (table === 'articles') return recordArticleQuery(h, client.from(table));
      return client.from(table);
    },
  };
}

/** Binds the shared plumbing to one file's hoisted state. */
export function namedRetrieval(h: RetrievalState) {
  const database = (articles?: SynthArticle[]) => databaseFor(h, articles);

  /** Installs the network trap and the frozen clock, and reseeds the corpus.
   *  Each file calls this from its own `beforeEach` so the trap stays visible
   *  at the point it takes effect. */
  function beforeEachRequest() {
    installNetworkTrap();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    for (const method of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, method).mockImplementation(() => {});
    h.sessions.clear(); h.chunks = []; h.keywords = null;
    database();
  }

  /** Asserts no request left the process, then restores the real clock. */
  function afterEachRequest() {
    expect(networkAttempts()).toEqual([]);
    vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  }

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

  const passagesFor = (system: string, articles: SynthArticle[]) => {
    const wanted = new Set(articles.map(urlOf));
    return deliveredPassages(system).filter((p) => wanted.has(p.url)).sort(byUrl);
  };
  const relevanceQueries = () => h.articleQueries.filter((q) => q.terms.length > 0);
  const queryOf = () => h.kbQueries[0]!.query;
  const selectedUrls = () => h.selectedArticles.map((a) => a.url);

  /** The context builder's own diagnostics for the last request. */
  const contextLog = () => vi.mocked(console.log).mock.calls
    .filter((c) => c[0] === '[agent/context] recent article count').map((c) => c[1]).at(-1) as Record<string, unknown>;

  /** One record about the subject the request names, and fourteen newer records
   *  about OTHER subjects that share what a relaxed query would keep. The
   *  target is older, so only a query that still identifies it can reach it. */
  function namedCorpus(name: string, stem: string) {
    const target = article({
      id: 'named-target', title: name,
      content: `${name}: the named organisation confirmed the decision at its Tuesday meeting. `
        + 'The final vote was seventeen to three.',
      published_at: hoursAgo(44), created_at: hoursAgo(44),
    });
    const decoys = Array.from({ length: 14 }, (_, i) => article({
      id: `other-subject-${i}`, title: `${stem} bulletin ${i}`,
      content: `${stem}: this bulletin concerns another organisation. `
        + 'Its committee postponed the decision to November.',
      published_at: hoursAgo(32 + i * 0.5), created_at: hoursAgo(32 + i * 0.5),
    }));
    database([target, ...decoys, ...FILLERS]);
    return { target, decoys };
  }

  /** The same subject/competitor construction at an ARBITRARY corpus size.
   *
   *  `namedCorpus` fixes one target against fourteen competitors. That single
   *  shape is what let package O's row-count selection rule look correct: the
   *  right answer was always the smaller result set. Varying the composition is
   *  what exposed it, so the sized form is shared here rather than living in a
   *  probe, and new selection behaviour must be measured across sizes. */
  function sizedCorpus(name: string, stem: string, targetCount: number, competitorCount: number) {
    const targets = Array.from({ length: targetCount }, (_, i) => article({
      id: `target-${i}`, title: i === 0 ? name : `${name} update ${i}`,
      content: `${name}: the named organisation confirmed the decision at its Tuesday meeting. `
        + `The final vote was seventeen to three. Record ${i}.`,
      published_at: hoursAgo(44 - i * 0.1), created_at: hoursAgo(44 - i * 0.1),
    }));
    const decoys = Array.from({ length: competitorCount }, (_, i) => article({
      id: `other-subject-${i}`, title: `${stem} bulletin ${i}`,
      content: `${stem}: this bulletin concerns another organisation. `
        + 'Its committee postponed the decision to November.',
      published_at: hoursAgo(32 + i * 0.5), created_at: hoursAgo(32 + i * 0.5),
    }));
    database([...targets, ...decoys, ...FILLERS]);
    return { targets, decoys };
  }

  return {
    database, beforeEachRequest, afterEachRequest, send, deliveredText, ask,
    passagesFor, relevanceQueries, queryOf, selectedUrls, contextLog, namedCorpus, sizedCorpus,
  };
}
