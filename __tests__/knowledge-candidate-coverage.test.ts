import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installNetworkTrap, networkAttempts } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// KNOWLEDGE CANDIDATE COVERAGE
//
// The keyword and source-title fallbacks used to score only the newest 1,200
// stored chunks. Past that size an older document - the Constitution, POPIA,
// the GNU statement - dropped out of the fallback entirely, and an API
// response ceiling below the requested limit (1,000 by default) shrank the
// window further. Candidates are now drawn by relevance from the whole corpus
// in bounded queries. This fake database models what the shared harness does
// not: a server response ceiling, ordering by several columns, tied
// timestamps, and an empty or failing hybrid RPC.
// ---------------------------------------------------------------------------

type Row = {
  id: string; content: string; source_title: string; title: string; document_type: string;
  topic_tags: string[]; chunk_index: number; created_at: string;
};
type Filter = { op: 'ilike'; column: string; value: string } | { op: 'in'; column: string; values: string[] };
type Recorded = { filters: Filter[]; orders: Array<{ column: string; ascending: boolean }>; limit?: number; returned: number; ids: string[] };

const h = vi.hoisted(() => ({
  current: null as null | { from: (t: string) => unknown; rpc: (n: string, a: Record<string, unknown>) => unknown },
  /** What the keyword model returns: text, or 'throw' for a provider failure.
   *  The real extractor runs on top of it, including its degradation paths. */
  model: 'throw' as string,
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: (table: string) => h.current!.from(table),
    rpc: (name: string, args: Record<string, unknown>) => h.current!.rpc(name, args),
  }),
}));
vi.mock('@/lib/knowledge/embed', () => ({ embedText: async () => [0.1, 0.2, 0.3] }));
// The real extractKeywords runs; only the model call beneath it is replaced.
// On a provider failure or empty output it returns the simplified question.
vi.mock('@/lib/ai/deepseek', () => ({
  callDeepSeek: async () => {
    if (h.model === 'throw') throw new Error('simulated provider failure');
    return { text: h.model };
  },
}));

import { searchKnowledgeBaseHybrid } from '@/lib/knowledge/search';

function likeCharacter(ch: string): string {
  if (ch === '%') return '[\\s\\S]*';
  if (ch === '_') return '[\\s\\S]';
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function likeToRegExp(pattern: string): RegExp {
  return new RegExp(`^${[...pattern].map(likeCharacter).join('')}$`, 'i');
}

/** A PostgREST-shaped fake: filters, then every order column in turn, then the
 *  smaller of the requested limit and the server's response ceiling. */
function fakeDatabase(rows: Row[], options: { ceiling?: number; rpc?: 'empty' | 'error' | Row[] } = {}) {
  const ceiling = options.ceiling ?? 1000;
  const selects: Recorded[] = [];
  class Query implements PromiseLike<{ data: unknown; error: null }> {
    private record: Recorded = { filters: [], orders: [], returned: 0, ids: [] };
    select() { return this; }
    ilike(column: string, value: string) { this.record.filters.push({ op: 'ilike', column, value }); return this; }
    in(column: string, values: string[]) { this.record.filters.push({ op: 'in', column, values }); return this; }
    order(column: string, o?: { ascending?: boolean }) { this.record.orders.push({ column, ascending: o?.ascending ?? true }); return this; }
    limit(n: number) { this.record.limit = n; return this; }
    then<A, B>(ok?: ((v: { data: unknown; error: null }) => A | PromiseLike<A>) | null, bad?: ((r: unknown) => B | PromiseLike<B>) | null) {
      let out = rows.filter((row) => this.record.filters.every((f) => {
        const value = String((row as Record<string, unknown>)[f.column] ?? '');
        return f.op === 'ilike' ? likeToRegExp(f.value).test(value) : f.values.includes(value);
      }));
      out = [...out].sort((a, b) => {
        for (const { column, ascending } of this.record.orders) {
          const av = String((a as Record<string, unknown>)[column]); const bv = String((b as Record<string, unknown>)[column]);
          if (av !== bv) return (av < bv ? -1 : 1) * (ascending ? 1 : -1);
        }
        return 0; // no further ordering: storage order decides, as in PostgreSQL
      });
      out = out.slice(0, Math.min(this.record.limit ?? Infinity, ceiling));
      this.record.returned = out.length;
      this.record.ids = out.map((r) => r.id);
      selects.push(this.record);
      return Promise.resolve({ data: out, error: null }).then(ok, bad);
    }
  }
  return {
    selects,
    client: {
      from: () => new Query(),
      rpc: async () => {
        if (options.rpc === 'error') return { data: null, error: { message: 'simulated RPC failure' } };
        if (Array.isArray(options.rpc)) return { data: options.rpc.map((r, i) => ({ ...r, rrf_score: 0.03, vector_rank: i + 1, matched_by: 'both' })), error: null };
        return { data: [], error: null };
      },
    },
  };
}

const stamp = (n: number) => `2026-09-${String(10 + Math.floor(n / 86400)).padStart(2, '0')}T${new Date((n % 86400) * 1000).toISOString().slice(11, 19)}.000Z`;
let serial = 0;
function row(source: string, type: string, content: string, created: string, index = serial): Row {
  serial += 1;
  return { id: `row-${String(serial).padStart(6, '0')}`, content, source_title: source, title: source, document_type: type, topic_tags: [], chunk_index: index, created_at: created };
}
/** Newer, unrelated material: enough of it to push old documents out of any
 *  newest-rows window. */
function newerFiller(count: number, text = 'Municipal budget statement on roads, clinics and refuse collection.'): Row[] {
  return Array.from({ length: count }, (_, i) => row(`Newer Report ${Math.floor(i / 100)}`, 'report', `${text} Item ${i}.`, stamp(500000 + i), i));
}

const POPIA = 'Protection of Personal Information Act 4 of 2013';
const POPIA_PASSAGE = 'CHAPTER 3 CONDITIONS FOR LAWFUL PROCESSING OF PERSONAL INFORMATION Part A Processing of personal information in general. Accountability 8. The responsible party must ensure that the conditions set out in this Chapter are complied with.';
const QUESTION = 'What are the POPIA conditions for lawful processing of personal information?';
const KEYWORDS = 'POPIA lawful processing personal information';

const delivered = (results: Array<{ source: string; chunk_index?: number | null; content: string }>) =>
  results.some((r) => r.source === POPIA && r.chunk_index === 1 && r.content.includes('CONDITIONS FOR LAWFUL PROCESSING'));

let db: ReturnType<typeof fakeDatabase>;
function loadCorpus(rows: Row[], options?: Parameters<typeof fakeDatabase>[1]) {
  db = fakeDatabase(rows, options);
  h.current = db.client;
}

beforeEach(() => {
  installNetworkTrap();
  serial = 0;
  h.model = 'throw';
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  expect(networkAttempts()).toEqual([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('older relevant documents stay reachable as the corpus grows', () => {
  it('beyond 1,200 stored chunks: an old POPIA passage is delivered with no hybrid RPC result', async () => {
    const old = row(POPIA, 'legislation', POPIA_PASSAGE, '2026-07-01T00:00:00.000Z', 1);
    loadCorpus([old, ...newerFiller(1500)], { rpc: 'empty' });
    const response = await searchKnowledgeBaseHybrid(QUESTION, 6, KEYWORDS);
    expect(delivered(response.results)).toBe(true);
  });

  it('under a 1,000-row response ceiling: still delivered, and no query asks past the ceiling', async () => {
    const old = row(POPIA, 'legislation', POPIA_PASSAGE, '2026-07-01T00:00:00.000Z', 1);
    loadCorpus([old, ...newerFiller(1100)], { ceiling: 1000, rpc: 'empty' });
    const response = await searchKnowledgeBaseHybrid(QUESTION, 6, KEYWORDS);
    expect(delivered(response.results)).toBe(true);
    for (const q of db.selects) expect(q.limit).toBeLessThanOrEqual(1000);
  });

  it('when the hybrid RPC fails outright: the fallback still delivers the passage', async () => {
    const old = row(POPIA, 'legislation', POPIA_PASSAGE, '2026-07-01T00:00:00.000Z', 1);
    loadCorpus([old, ...newerFiller(1300)], { rpc: 'error' });
    const response = await searchKnowledgeBaseHybrid(QUESTION, 6, KEYWORDS);
    expect(delivered(response.results)).toBe(true);
  });

  it('a relevant row outranked by newer rows on each common term alone is found by the combined query', async () => {
    // Every row shares one title, so no title lookup can reach the target on
    // its own; each single-term content lookup is filled by newer rows.
    const statement = 'The department will ring-fence infrastructure funding for bulk water schemes in every district.';
    const target = row('Capital Plan', 'report', statement, '2026-07-01T00:00:00.000Z', 3);
    const rows = [
      target,
      ...newerFiller(300, 'Infrastructure maintenance schedules were published.').map((r) => ({ ...r, source_title: 'Capital Plan', title: 'Capital Plan' })),
      ...newerFiller(300, 'Funding allocations were confirmed.').map((r) => ({ ...r, source_title: 'Capital Plan', title: 'Capital Plan' })),
      // Unrelated newer material, neutrally titled so that title scoring for
      // "report" cannot outrank the target for reasons unrelated to coverage.
      ...newerFiller(1200).map((r) => ({ ...r, source_title: 'Municipal Budget Statement', title: 'Municipal Budget Statement' })),
    ];
    loadCorpus(rows, { rpc: 'empty' });
    const response = await searchKnowledgeBaseHybrid('Which report covers infrastructure funding?', 6, 'infrastructure funding report');
    expect(response.results.some((r) => r.id === target.id && r.content.includes('ring-fence infrastructure funding'))).toBe(true);
  });
});

describe('the topic survives the lookup budget', () => {
  // Counterexamples from the independent review of revision 2.
  it('keeps the answer when common terms require narrowing and the title provides no shortcut', async () => {
    const target = row('Capital Plan', 'report', 'The department will ring-fence infrastructure funding for bulk water schemes in every district.', '2026-07-01T00:00:00.000Z', 0);
    const fillers = Array.from({ length: 400 }, (_, i) => row('Capital Plan', 'report',
      i < 200 ? 'Infrastructure maintenance schedules were published.' : 'Funding allocations were confirmed.',
      '2026-09-01T00:00:00.000Z', i + 1));
    loadCorpus([target, ...fillers], { rpc: 'empty', ceiling: 1000 });
    const response = await searchKnowledgeBaseHybrid('Which report covers infrastructure funding?', 6, 'infrastructure funding report');
    expect(response.results.some((r) => r.id === target.id)).toBe(true);
  });

  it('keeps a short operative topic despite longer question framing', async () => {
    const target = row('National Budget Speech 2026', 'budget', 'The VAT rate remains unchanged at 15 per cent.', '2026-09-01T00:00:00.000Z', 0);
    loadCorpus([target], { rpc: 'empty', ceiling: 1000 });
    const response = await searchKnowledgeBaseHybrid('Explain the official government position regarding the proposed VAT increase.', 6, 'VAT government budget proposed increase');
    expect(response.results.some((r) => r.id === target.id)).toBe(true);
  });

  // Beyond the one counterexample: another short topic, with and without keywords.
  it('keeps another short topic among long framing words, with keywords', async () => {
    const target = row('Health Policy Brief', 'policy_document', 'The NHI rollout will be phased over five years.', '2026-08-01T00:00:00.000Z', 0);
    loadCorpus([target, ...newerFiller(1300)], { rpc: 'empty', ceiling: 1000 });
    const response = await searchKnowledgeBaseHybrid('Please explain the official government position regarding the proposed NHI rollout.', 6, 'NHI rollout government');
    expect(response.results.some((r) => r.id === target.id)).toBe(true);
  });

  it('keeps a short topic when extraction fails and falls back to the simplified question', async () => {
    const target = row('Health Policy Brief', 'policy_document', 'The NHI rollout will be phased over five years.', '2026-08-01T00:00:00.000Z', 0);
    loadCorpus([target, ...newerFiller(1300)], { rpc: 'empty', ceiling: 1000 });
    const response = await searchKnowledgeBaseHybrid('Please explain the official government position regarding the proposed NHI rollout.', 6);
    expect(response.results.some((r) => r.id === target.id)).toBe(true);
  });

  it('never looks up the whole question, however short', async () => {
    loadCorpus([row('Capital Plan', 'report', 'Infrastructure funding plan.', '2026-07-01T00:00:00.000Z', 0)], { rpc: 'empty' });
    await searchKnowledgeBaseHybrid('Which report covers infrastructure funding?', 6, 'infrastructure funding report');
    const patterns = db.selects.flatMap((q) => q.filters.filter((f) => f.op === 'ilike').map((f) => (f as { value: string }).value));
    expect(patterns).not.toContain('%which%report%covers%infrastructure%funding%');
    expect(patterns.every((p) => p.split('%').filter(Boolean).length <= 5)).toBe(true);
  });
});

describe('ordering is deterministic when timestamps tie', () => {
  it('returns the same results whatever the storage order of tied rows', async () => {
    const tied = '2026-08-01T00:00:00.000Z';
    const make = () => {
      serial = 0;
      return [
        row(POPIA, 'legislation', POPIA_PASSAGE, tied, 1),
        ...Array.from({ length: 400 }, (_, i) => row(POPIA, 'legislation', `Personal information clause ${i} on lawful processing and retention.`, tied, i + 2)),
      ];
    };
    const runWith = async (rows: Row[]) => {
      loadCorpus(rows, { rpc: 'empty' });
      return (await searchKnowledgeBaseHybrid(QUESTION, 6, KEYWORDS)).results.map((r) => `${r.source}#${r.chunk_index}`);
    };
    const forward = await runWith(make());
    const reversed = await runWith(make().reverse());
    const shuffled = await runWith(make().sort((a, b) => (a.id.charCodeAt(5) % 3) - (b.id.charCodeAt(5) % 3) || b.id.localeCompare(a.id)));
    expect(reversed).toEqual(forward);
    expect(shuffled).toEqual(forward);
    // Every candidate query breaks timestamp ties by id.
    for (const q of db.selects) expect(q.orders).toEqual([{ column: 'created_at', ascending: false }, { column: 'id', ascending: true }]);
  });
});

describe('the candidate queries stay bounded and filtered', () => {
  it('every query is term-filtered, limited, and within the bounded query count', async () => {
    const old = row(POPIA, 'legislation', POPIA_PASSAGE, '2026-07-01T00:00:00.000Z', 1);
    loadCorpus([old, ...newerFiller(2000)], { rpc: 'empty' });
    await searchKnowledgeBaseHybrid(QUESTION, 6, KEYWORDS);
    expect(db.selects.length).toBeGreaterThan(0);
    expect(db.selects.length).toBeLessThanOrEqual(24);
    for (const q of db.selects) {
      expect(q.filters.some((f) => f.op === 'ilike')).toBe(true); // never a whole-corpus scan
      expect(q.limit).toBeLessThanOrEqual(150);
    }
    expect(db.selects.reduce((n, q) => n + q.returned, 0)).toBeLessThanOrEqual(24 * 150);
  });

  it('a class filter reaches every candidate query and nothing outside the class is delivered', async () => {
    const old = row(POPIA, 'legislation', POPIA_PASSAGE, '2026-07-01T00:00:00.000Z', 1);
    const manifesto = row('Some Party 2024 Election Manifesto', 'manifesto', 'We will protect personal information and lawful processing of data.', '2026-09-20T00:00:00.000Z', 4);
    loadCorpus([old, manifesto, ...newerFiller(1300)], { rpc: 'empty' });
    const response = await searchKnowledgeBaseHybrid(QUESTION, 6, KEYWORDS, { documentTypes: ['legislation'] });
    expect(delivered(response.results)).toBe(true);
    expect(response.results.every((r) => r.source_type === 'legislation')).toBe(true);
    for (const q of db.selects) {
      expect(q.filters).toContainEqual({ op: 'in', column: 'document_type', values: ['legislation'] });
    }
  });
});

// ---------------------------------------------------------------------------
// Revision 4: one-word questions, and narrowing that does not depend on the
// order or quality of the retrieval keywords. Counterexamples from the
// independent review of revision 3.
// ---------------------------------------------------------------------------

describe('a one-word question is a usable search term', () => {
  it.each(['VAT', 'NHI', 'housing', 'budget'])('%s is delivered with keywords supplied and an empty hybrid result', async (query) => {
    const target = row('Policy Brief', 'policy_document', `This document discusses ${query} and its proposed implementation.`, '2026-08-01T00:00:00.000Z', 0);
    loadCorpus([target], { rpc: 'empty', ceiling: 1000 });
    const response = await searchKnowledgeBaseHybrid(query, 6, query);
    expect(response.results.some((r) => r.id === target.id)).toBe(true);
  });

  it.each(['VAT', 'housing'])('%s is delivered through the extractor fallback when the hybrid RPC fails', async (query) => {
    const target = row('Policy Brief', 'policy_document', `This document discusses ${query} and its proposed implementation.`, '2026-08-01T00:00:00.000Z', 0);
    loadCorpus([target, ...newerFiller(1300)], { rpc: 'error', ceiling: 1000 });
    const response = await searchKnowledgeBaseHybrid(query, 6);
    expect(response.results.some((r) => r.id === target.id)).toBe(true);
  });
});

const NARROWING_QUESTION = 'Which report covers infrastructure funding?';
const NARROWING_TARGET = 'The department will ring-fence infrastructure funding for bulk water schemes in every district.';

/** The review's 401-row fixture: one title for every row, so no title lookup
 *  can single out the target; 200 newer rows per common term, so each
 *  single-term content lookup is filled before it reaches the older target. */
function narrowingCorpus() {
  const target = row('Capital Plan', 'report', NARROWING_TARGET, '2026-07-01T00:00:00.000Z', 0);
  const fillers = Array.from({ length: 400 }, (_, i) => row('Capital Plan', 'report',
    i < 200 ? 'Infrastructure maintenance schedules were published.' : 'Funding allocations were confirmed.',
    '2026-09-01T00:00:00.000Z', i + 1));
  return { target, rows: [target, ...fillers] };
}

const KEYWORD_PATHS: Array<[string, { supplied?: string; model?: string }]> = [
  ['useful supplied keywords', { supplied: 'infrastructure funding report' }],
  ['supplied keywords in an unfavourable order', { supplied: 'report covers infrastructure funding' }],
  ['empty supplied keywords', { supplied: '' }],
  ['the simplified question supplied as keywords', { supplied: 'which report covers infrastructure funding' }],
  ['successful extraction', { model: 'infrastructure funding report' }],
  ['successful extraction in an unfavourable order', { model: 'report funding infrastructure' }],
  ['extraction returning empty output (falls back to the simplified question)', { model: '' }],
  ['extraction provider failure (falls back to the simplified question)', { model: 'throw' }],
];

describe('narrowing survives any keyword order or degradation', () => {
  it.each(KEYWORD_PATHS.flatMap(([label, path]) => (['empty', 'error'] as const).map((rpc) => [`${label}, hybrid RPC ${rpc}`, path, rpc] as const)))(
    '%s', async (_label, path, rpc) => {
      const { target, rows } = narrowingCorpus();
      if (path.model !== undefined) h.model = path.model;
      loadCorpus(rows, { rpc, ceiling: 1000 });
      const response = await searchKnowledgeBaseHybrid(NARROWING_QUESTION, 6, path.supplied);
      expect(response.results.some((r) => r.id === target.id)).toBe(true);
      // Neither a title lookup nor any single-term lookup returned the target:
      // only a combined lookup could have delivered it.
      const single = db.selects.filter((q) => q.filters.filter((f) => f.op === 'ilike').length === 1);
      expect(single.every((q) => !q.ids.includes(target.id))).toBe(true);
      const combinedHit = db.selects.filter((q) => q.filters.filter((f) => f.op === 'ilike').length === 2 && q.ids.includes(target.id));
      expect(combinedHit.length).toBeGreaterThan(0);
    });

  it('never pairs a term with a word that has no content matches', async () => {
    const { rows } = narrowingCorpus();
    loadCorpus(rows, { rpc: 'empty', ceiling: 1000 });
    await searchKnowledgeBaseHybrid(NARROWING_QUESTION, 6, 'which report covers infrastructure funding');
    const pairs = db.selects.filter((q) => q.filters.filter((f) => f.op === 'ilike').length === 2)
      .map((q) => q.filters.filter((f) => f.op === 'ilike').map((f) => (f as { value: string }).value).sort().join(' & '));
    expect(pairs).toEqual(['%funding% & %infrastructure%']);
  });

  it('stays within 24 queries of at most 150 rows when many terms are common', async () => {
    const words = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel'];
    const rows = words.flatMap((w) => Array.from({ length: 160 }, (_, i) => row('Shared Title', 'report', `${w} note ${i}`, '2026-09-01T00:00:00.000Z', i)));
    loadCorpus(rows, { rpc: 'empty', ceiling: 1000 });
    await searchKnowledgeBaseHybrid(words.join(' '), 6, words.join(' '));
    expect(db.selects.length).toBeLessThanOrEqual(24);
    for (const q of db.selects) expect(q.limit).toBeLessThanOrEqual(150);
  });
});


describe('ordinary long and short questions keep their topic within the budget', () => {
  // Real questions carry 15-19 usable terms. With extraction degraded, the
  // keywords are the question itself, so priority is question order and the
  // topic often comes last.
  const LONG_VAT = 'Could you please tell me in plain detail what the current government has officially said recently about the proposed VAT increase for households?';
  const LONG_EFF = 'I am preparing a briefing for our board and need to understand what the ANC manifesto says about land expropriation without compensation and how it compares with the EFF position';
  const LONG_METROS = 'Summarise what the latest poverty statistics say about the number of people living below the lower bound poverty line in rural provinces compared with urban metros since 2015';

  it.each([
    ['a 16-term question whose topic comes last', LONG_VAT, 'The VAT rate remains unchanged at 15 per cent.'],
    ['a 19-term question whose distinguishing words come last', LONG_METROS, 'Urban metros recorded lower poverty headcounts than rural areas.'],
  ])('%s is delivered with extraction degraded and no hybrid result', async (_label, question, text) => {
    const target = row('Reference Note', 'report', text, '2026-07-01T00:00:00.000Z', 0);
    loadCorpus([target, ...newerFiller(1300)], { rpc: 'error', ceiling: 1000 });
    const response = await searchKnowledgeBaseHybrid(question, 6);
    expect(response.results.some((r) => r.id === target.id)).toBe(true);
  });

  it('a 17-term comparison question reaches a passage on its last-named party', async () => {
    const target = row('Party Position Note', 'report', 'The EFF position is expropriation without compensation for equal redistribution.', '2026-07-01T00:00:00.000Z', 0);
    loadCorpus([target, ...newerFiller(1300)], { rpc: 'empty', ceiling: 1000 });
    const response = await searchKnowledgeBaseHybrid(LONG_EFF, 6, '');
    expect(response.results.some((r) => r.id === target.id)).toBe(true);
  });

  it('a two-word question keeps both words as terms even with empty keywords', async () => {
    const target = row('Council Minutes', 'report', 'The municipal budget was tabled in council.', '2026-07-01T00:00:00.000Z', 0);
    // Neutral filler: the default filler itself mentions a municipal budget.
    loadCorpus([target, ...newerFiller(1300, 'Road maintenance schedule update.')], { rpc: 'empty', ceiling: 1000 });
    const response = await searchKnowledgeBaseHybrid('Municipal budget', 6, '');
    expect(response.results.some((r) => r.id === target.id)).toBe(true);
    const patterns = db.selects.flatMap((q) => q.filters.filter((f) => f.op === 'ilike').map((f) => (f as { value: string }).value));
    expect(patterns).not.toContain('%municipal%budget%');
  });

  it('a long question whose every term is common still makes at most 24 queries', async () => {
    const words = LONG_METROS.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length >= 3);
    const rows = words.flatMap((w, k) => Array.from({ length: 160 }, (_, i) => row('Shared Title', 'report', `${w} observation ${k}-${i}`, '2026-09-01T00:00:00.000Z', i)));
    loadCorpus(rows, { rpc: 'empty', ceiling: 1000 });
    await searchKnowledgeBaseHybrid(LONG_METROS, 6);
    expect(db.selects.length).toBeLessThanOrEqual(24);
    for (const q of db.selects) expect(q.limit).toBeLessThanOrEqual(150);
  });
});

// ---------------------------------------------------------------------------
// Revision 5: title-based candidate coverage beyond the first terms.
// Counterexamples from the independent review of revision 4: the subject of
// a question appears only in a document title, not in the passage.
// ---------------------------------------------------------------------------

/** Newer unrelated material, titled and worded so that it shares no term
 *  with the questions below and cannot outrank the target on title scoring. */
const roadsFiller = () => newerFiller(1300, 'Road maintenance schedule update.')
  .map((r) => ({ ...r, source_title: 'Roads Bulletin', title: 'Roads Bulletin' }));

const TITLE_QUESTION = 'Which report explains NHI?';
const TITLE_PASSAGE = 'Universal access will be funded through pooled public revenue.';

/** The subject sits in one title column only; the other title and the
 *  passage never mention it. */
function titleOnlyTarget(column: 'source_title' | 'title') {
  const target = row('Health Funding Paper', 'policy_document', TITLE_PASSAGE, '2026-08-01T00:00:00.000Z', 0);
  target[column] = 'NHI Policy Brief';
  return target;
}

describe('a subject found only in a document title is delivered', () => {
  const KEYWORDS: Array<[string, { supplied?: string; model?: string; rpc: 'empty' | 'error' }]> = [
    ['empty supplied keywords', { supplied: '', rpc: 'empty' }],
    ['poorly ordered supplied keywords', { supplied: 'explains report nhi', rpc: 'empty' }],
    ['extractor provider failure (simplified-question fallback), hybrid failed', { model: 'throw', rpc: 'error' }],
    ['extractor empty output (simplified-question fallback), hybrid empty', { model: '', rpc: 'empty' }],
    ['useful supplied keywords (control)', { supplied: 'NHI', rpc: 'empty' }],
    ['useful extracted keywords (control)', { model: 'NHI report', rpc: 'empty' }],
  ];
  it.each((['source_title', 'title'] as const).flatMap((column) => KEYWORDS.map(([label, path]) => [column, label, path] as const)))(
    'in %s, with %s', async (column, _label, path) => {
      const target = titleOnlyTarget(column);
      if (path.model !== undefined) h.model = path.model;
      loadCorpus([target, ...roadsFiller()], { rpc: path.rpc, ceiling: 1000 });
      const response = await searchKnowledgeBaseHybrid(TITLE_QUESTION, 6, path.supplied);
      expect(response.results.some((r) => r.id === target.id)).toBe(true);
    });

  it('a short question looks up every term in content and in both title columns', async () => {
    loadCorpus([titleOnlyTarget('title')], { rpc: 'empty', ceiling: 1000 });
    await searchKnowledgeBaseHybrid(TITLE_QUESTION, 6, '');
    const lookups = new Set(db.selects.map((q) => q.filters.filter((f) => f.op === 'ilike').map((f) => `${f.column}:${(f as { value: string }).value}`).join(' & ')));
    for (const term of ['report', 'explains', 'nhi']) {
      for (const column of ['content', 'source_title', 'title']) expect(lookups).toContain(`${column}:%${term}%`);
    }
  });

  it('an eight-term question reaches a subject named last and found only in a title', async () => {
    const target = row('Health Funding Paper', 'policy_document', TITLE_PASSAGE, '2026-08-01T00:00:00.000Z', 0);
    target.title = 'Rollout Guidance';
    loadCorpus([target, ...roadsFiller()], { rpc: 'error', ceiling: 1000 });
    const response = await searchKnowledgeBaseHybrid('Please explain which official department report covers the rollout?', 6);
    expect(response.results.some((r) => r.id === target.id)).toBe(true);
    expect(db.selects.length).toBeLessThanOrEqual(24);
  });

  it('content-based retrieval is preserved when the titles are neutral', async () => {
    const target = row('Health Funding Paper', 'policy_document', 'The NHI fund will pool public revenue for universal access.', '2026-08-01T00:00:00.000Z', 0);
    loadCorpus([target, ...roadsFiller()], { rpc: 'empty', ceiling: 1000 });
    const response = await searchKnowledgeBaseHybrid(TITLE_QUESTION, 6, '');
    expect(response.results.some((r) => r.id === target.id)).toBe(true);
  });
});
