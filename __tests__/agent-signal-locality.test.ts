import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { installNetworkTrap, makeSupabase, type SynthArticle, type Ev } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// GEOGRAPHIC SCOPE OF SUPPORTING SIGNALS.
//
// The Q3-R1 failure did not only pick the wrong articles. It answered a Western
// Cape question with a national party's watchlist narrative shift, because the
// narrative query is scoped by the client's watchlist and the time window and
// by nothing else. Entity identity is not geography, and neither is a passing
// province mention: applicability has to come from the signal's own source
// articles.
//
// These are PIPELINE tests. They assert what the assembled request contains and
// how it is labelled. No provider is called, and nothing here guarantees that a
// model honours a label — that is a live question, not a unit one.
//
// Synthetic corpus throughout: no acceptance article, id, publisher or question
// wording is hardcoded, so the behaviour is tested rather than the incident.
// ---------------------------------------------------------------------------

vi.mock('@/lib/knowledge/search', async (io) => {
  const actual = await io<typeof import('@/lib/knowledge/search')>();
  return {
    ...actual,
    searchKnowledgeBaseHybrid: async () => ({
      results: [], sources: [],
      vectorAttempted: false, keywordFallbackUsed: false, sourceTitleFallbackUsed: false,
    }),
    searchPmgContent: async () => [],
  };
});
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async (q: string) => q }));

import { buildAgentContext, classifyNarrativeLocality, narrativeKey } from '@/lib/ai/agent-context';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';

const NOW = Date.parse('2026-05-20T09:00:00.000Z');
const ago = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

const PARTY = 'ent-party';

function article(over: Partial<SynthArticle> & { ev: Ev; id: string }): SynthArticle {
  return {
    id: over.id, ev: over.ev,
    title: over.title ?? 'Report',
    content: over.content ?? 'Body text.',
    summary: null,
    source_name: over.source_name ?? 'Wire',
    platform: 'rss',
    published_at: over.published_at ?? ago(3),
    created_at: over.created_at ?? ago(3),
    url: `https://pub.example/${over.id}`,
    issue_categories: [], dominant_themes: [],
    entity_mentions: [{ entity_id: PARTY, entity_name: 'Example Party' }],
    province_tags: over.province_tags ?? [],
  } as SynthArticle;
}

/** A shift whose sources report from the province in question. */
const localSourceArticle = article({
  ev: 'LOCAL-SRC' as Ev, id: 'src-local',
  title: 'Stellenbosch council approves refuse tariff',
  content: 'The Stellenbosch municipal council approved a refuse tariff increase on Tuesday. '.repeat(6),
  province_tags: ['western_cape'],
});

/** A shift whose sources are about somewhere else entirely. The province tag is
 *  present because the text mentions the place once, late. */
const remoteSourceArticle = article({
  ev: 'REMOTE-SRC' as Ev, id: 'src-remote',
  title: 'Pretoria caucus reshuffles its leadership',
  content: 'The Pretoria caucus reshuffled its leadership this week in Gauteng. '.repeat(6)
    + ' A delegate noted the contrast with Cape Town.',
  province_tags: ['gauteng', 'western_cape'],
});

/** Plain local reporting, so the article path always has something to select. */
const localReport = article({
  ev: 'LOCAL-REPORT' as Ev, id: 'art-local',
  title: 'Stellenbosch municipal water outage enters third day',
  content: 'Residents in Stellenbosch reported a third day without municipal water supply. '.repeat(6),
  province_tags: ['western_cape'],
});

function corpusWith(sampleIds: string[]) {
  return {
    articles: [localReport, localSourceArticle, remoteSourceArticle],
    entities: [{ id: PARTY, name: 'Example Party' }],
    watchlist: [{ entity_id: PARTY, name: 'Example Party' }],
    narratives: [{
      entity_id: PARTY,
      detected_at: ago(2),
      shift_type: 'spike_negative',
      magnitude: 3,
      narrative_tag: 'negative volume spike (3 vs 0 articles)',
      source_count: 2,
      sample_article_ids: sampleIds,
      is_active: true,
    }],
  };
}

const PROVINCE_QUESTION = 'What municipal service issues are being reported in the Western Cape today?';
const NATIONAL_QUESTION = 'What is the national picture on municipal service delivery today?';

async function assemble(sampleIds: string[], question: string) {
  const { client } = makeSupabase(corpusWith(sampleIds));
  const context = await buildAgentContext('client-1', question, client as never);
  return { context, prompt: buildSystemPrompt(context, [], 'query', 1_000) };
}

beforeEach(() => {
  installNetworkTrap();
  vi.useFakeTimers(); vi.setSystemTime(NOW);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('a signal earns local standing from its own sources, not its entity', () => {
  it('does not treat a national shift as local when its sources report elsewhere', async () => {
    const { context, prompt } = await assemble(['src-remote'], PROVINCE_QUESTION);
    const shift = context.recent_narratives![0];

    expect(shift.local_applicability).toBe('not_established');
    // Present, and separated — not deleted, and not competing.
    expect(prompt).toContain('NATIONAL WATCHLIST BACKGROUND');
    expect(prompt).toMatch(/NOT local reporting/);
    const localSection = prompt.slice(
      prompt.indexOf('RECENT NARRATIVES'), prompt.indexOf('NATIONAL WATCHLIST BACKGROUND'));
    expect(localSection).toContain('No recent narrative shifts detected.');
  });

  it('does treat it as local when its own sources report from the province', async () => {
    const { context, prompt } = await assemble(['src-local'], PROVINCE_QUESTION);

    expect(context.recent_narratives![0].local_applicability).toBe('local');
    expect(prompt).not.toContain('NATIONAL WATCHLIST BACKGROUND');
    expect(prompt).toContain('Example Party');
  });

  it('treats an unreadable or absent sample as NOT established, never as local', async () => {
    const { context } = await assemble([], PROVINCE_QUESTION);
    expect(context.recent_narratives![0].local_applicability).toBe('not_established');
  });

  it('carries the same standing into proxy risk candidates', async () => {
    const { context } = await assemble(['src-remote'], PROVINCE_QUESTION);
    const fromNarrative = (context.proxy_risk_candidates ?? [])
      .filter((c) => c.signal_type === 'negative_narrative_shift' || c.signal_type === 'volume_spike');
    expect(fromNarrative.length).toBeGreaterThan(0);
    for (const c of fromNarrative) expect(c.local_applicability).toBe('not_established');
  });
});

describe('a mixed sample is not a local metric', () => {
  // Independently reproduced blocker. "One sample is local" was being read as
  // "the metric is local", which turned a mixed national aggregate into a
  // provincial finding — the same error as reading a national statistic as a
  // provincial one, arrived at from the other end.
  it('classifies a sample spanning two provinces as partial, not local', async () => {
    const { context } = await assemble(['src-local', 'src-remote'], PROVINCE_QUESTION);
    expect(context.recent_narratives![0].local_applicability).toBe('partial');
  });

  it('classifies an incomplete sample as partial even when every readable id is local', async () => {
    // An id that cannot be read is a gap in the sample, not a local source, so
    // it cannot count towards a wholly-local classification either.
    const { context } = await assemble(['src-local', 'no-such-article'], PROVINCE_QUESTION);
    expect(context.recent_narratives![0].local_applicability).toBe('partial');
  });

  it('keeps a partial signal out of the local section and labels it', async () => {
    const { prompt } = await assemble(['src-local', 'src-remote'], PROVINCE_QUESTION);
    const localSection = prompt.slice(
      prompt.indexOf('RECENT NARRATIVES'), prompt.indexOf('NATIONAL WATCHLIST BACKGROUND'));
    expect(localSection).toContain('No recent narrative shifts detected.');
    expect(prompt).toContain('[PART OF SAMPLE LOCAL; REMAINDER NOT ESTABLISHED]');
    expect(prompt).toMatch(/the metric is wider than the area/);
  });

  it('carries partial through to proxy risk rendering', async () => {
    const { context, prompt } = await assemble(['src-local', 'src-remote'], PROVINCE_QUESTION);
    const fromNarrative = (context.proxy_risk_candidates ?? [])
      .filter((c) => c.signal_type === 'negative_narrative_shift' || c.signal_type === 'volume_spike');
    expect(fromNarrative.length).toBeGreaterThan(0);
    for (const c of fromNarrative) expect(c.local_applicability).toBe('partial');
    expect(prompt).toContain('PROXY RISK BACKGROUND');
  });

  it('states that sample locality does not establish the metric\'s scope', async () => {
    const { prompt } = await assemble(['src-local'], PROVINCE_QUESTION);
    expect(prompt).toMatch(/SAMPLED source articles/);
    expect(prompt).toMatch(/not the whole set the metric was computed over/);
    expect(prompt).toMatch(/none may be reported as one/);
  });

  it('distinguishes the two background reasons rather than merging them', async () => {
    const mixed = await assemble(['src-local', 'src-remote'], PROVINCE_QUESTION);
    expect(mixed.prompt).toContain('[PART OF SAMPLE LOCAL; REMAINDER NOT ESTABLISHED]');
    expect(mixed.prompt).not.toContain('[LOCAL APPLICABILITY NOT ESTABLISHED]');

    const remote = await assemble(['src-remote'], PROVINCE_QUESTION);
    expect(remote.prompt).toContain('[LOCAL APPLICABILITY NOT ESTABLISHED]');
    expect(remote.prompt).not.toContain('[PART OF SAMPLE LOCAL; REMAINDER');
  });

  it('claims only what was checked, in both labels', async () => {
    // Neither label may assert a finding the pipeline did not make. An unread
    // source is not a confirmed non-local source, and an unestablished locality
    // is not a demonstrated absence of one.
    const mixed = await assemble(['src-local', 'src-remote'], PROVINCE_QUESTION);
    expect(mixed.prompt).not.toMatch(/MIXES LOCAL AND NON-LOCAL/);
    expect(mixed.prompt).toMatch(/statements about what was checked, not about what is true/);

    const remote = await assemble(['src-remote'], PROVINCE_QUESTION);
    expect(remote.prompt).toMatch(/which is not the same as knowing none does/);
    expect(remote.prompt).not.toMatch(/has no source reporting from there/);
  });
});

describe('an unreadable sample is not reported as non-local, through real assembly', () => {
  // Independently reproduced. One sampled source is local and the other id does
  // not resolve to a row. The classification is 'partial' — correctly, because
  // the sample is not wholly established — but the label must not say the
  // remainder was found to be somewhere else.
  it('labels a part-read sample without asserting confirmed non-local sources', async () => {
    const { context, prompt } = await assemble(['src-local', 'no-such-article'], PROVINCE_QUESTION);

    expect(context.recent_narratives![0].local_applicability).toBe('partial');
    expect(prompt).not.toMatch(/MIXES LOCAL AND NON-LOCAL/);
    expect(prompt).toContain('[PART OF SAMPLE LOCAL; REMAINDER NOT ESTABLISHED]');
    // …and the reason wording admits both causes rather than picking one.
    expect(prompt).toMatch(/report from elsewhere or could not be read/);
  });

  it('reaches the same wording when the whole sample is unreadable', async () => {
    const { context, prompt } = await assemble(['no-such-a', 'no-such-b'], PROVINCE_QUESTION);
    expect(context.recent_narratives![0].local_applicability).toBe('not_established');
    expect(prompt).toContain('[LOCAL APPLICABILITY NOT ESTABLISHED]');
    expect(prompt).toMatch(/which is not the same as knowing none does/);
  });
});

describe('a failed lookup degrades to unestablished, through real assembly', () => {
  let articleIdReads = 0;

  /** Replaces `.in()` on the articles builder with a database failure.
   *
   *  The builder returns ITSELF from every chained call, so a plain proxy is
   *  escaped the moment production calls `.select()`. Re-wrapping on each call
   *  that hands the builder back keeps the interception in place along the whole
   *  chain. Only the locality lookup filters articles by id, so nothing else is
   *  affected. */
  const failArticleIdReads = (target: Record<string, unknown>): Record<string, unknown> =>
    new Proxy(target, {
      get: (t, prop, receiver) => {
        if (prop === 'in') return failingIn;
        const value = Reflect.get(t, prop, receiver);
        if (typeof value !== 'function') return value;
        return rewrapping(t, value as (...a: unknown[]) => unknown);
      },
    });

  const failingIn = () => {
    articleIdReads += 1;
    return Promise.resolve({ data: null, error: { code: '08006' } });
  };

  const rewrapping = (t: Record<string, unknown>, fn: (...a: unknown[]) => unknown) =>
    (...args: unknown[]) => {
      const result = fn.apply(t, args);
      return result === t ? failArticleIdReads(t) : result;
    };

  /** A client whose article-by-id reads fail. Everything else the context
   *  builder needs still resolves, so the failure is isolated to this leg. */
  function clientWithFailingArticleReads(sampleIds: string[]) {
    const { client } = makeSupabase(corpusWith(sampleIds));
    const inner = client.from.bind(client);
    articleIdReads = 0;
    return {
      ...client,
      from: (table: string) => {
        const builder = inner(table) as unknown as Record<string, unknown>;
        return table === 'articles' ? failArticleIdReads(builder) : builder;
      },
      articleReadFailures: () => articleIdReads,
    };
  }

  it('still answers, with applicability unestablished and nothing claimed', async () => {
    const client = clientWithFailingArticleReads(['src-local']);
    const context = await buildAgentContext('client-1', PROVINCE_QUESTION, client as never);
    const prompt = buildSystemPrompt(context, [], 'query', 1_000);

    expect(client.articleReadFailures()).toBeGreaterThan(0);
    expect(context.recent_narratives![0].local_applicability).toBe('not_established');
    // The request is still assembled and still carries its article evidence.
    expect(context.top_articles.length).toBeGreaterThan(0);
    expect(prompt).toContain('CURRENT ARTICLES');
    expect(prompt).toContain('[LOCAL APPLICABILITY NOT ESTABLISHED]');
    expect(prompt).not.toMatch(/MIXES LOCAL AND NON-LOCAL/);
  });
});

describe('the optional locality read is bounded, and its failures are legible', () => {
  const shift = {
    entity_id: PARTY, detected_at: ago(2), shift_type: 'spike_negative',
    sample_article_ids: ['src-local'], is_active: true,
  };

  it('settles within its deadline against a client that ignores cancellation', async () => {
    // Requesting cancellation is not a bound: a client that ignores the abort
    // signal would hold a paid request open indefinitely. The read is raced
    // against a timer as well as signalled.
    const ignoresCancellation = {
      from: () => ({ select: () => ({ in: () => new Promise(() => {}) }) }),
    };
    let settled: Map<string, unknown> | undefined;
    const pending = classifyNarrativeLocality(ignoresCancellation as never, [shift], ['western_cape'])
      .then((r) => { settled = r; });

    await vi.advanceTimersByTimeAsync(2_000);
    await pending;
    expect(settled, 'must not hang on an uncancellable client').toBeDefined();
    expect(settled!.get(narrativeKey(shift))).toBe('not_established');
  });

  it('reports a query error as an error, not as an empty result', async () => {
    const logs: unknown[][] = [];
    (console.log as unknown as { mockImplementation: (f: (...a: unknown[]) => void) => void })
      .mockImplementation((...a: unknown[]) => { logs.push(a); });

    const failing = {
      from: () => ({ select: () => ({ in: async () => ({ data: null, error: { code: '42P01' } }) }) }),
    };
    const result = await classifyNarrativeLocality(failing as never, [shift], ['western_cape']);
    expect(result.get(narrativeKey(shift))).toBe('not_established');

    const entry = logs.find((a) => a[0] === '[agent/context] narrative locality lookup');
    expect(entry, 'the outcome is logged').toBeTruthy();
    expect((entry![1] as { outcome: string }).outcome).toBe('error');
  });

  it('reports an honest empty result as ok with zero rows', async () => {
    const logs: unknown[][] = [];
    (console.log as unknown as { mockImplementation: (f: (...a: unknown[]) => void) => void })
      .mockImplementation((...a: unknown[]) => { logs.push(a); });

    const empty = { from: () => ({ select: () => ({ in: async () => ({ data: [], error: null }) }) }) };
    const result = await classifyNarrativeLocality(empty as never, [shift], ['western_cape']);
    expect(result.get(narrativeKey(shift))).toBe('not_established');

    const payload = logs.find((a) => a[0] === '[agent/context] narrative locality lookup')![1] as {
      outcome: string; rows_returned: number;
    };
    expect(payload.outcome).toBe('ok');
    expect(payload.rows_returned).toBe(0);
  });

  it('logs no exception message, only safe diagnostic fields', async () => {
    const logs: unknown[][] = [];
    (console.log as unknown as { mockImplementation: (f: (...a: unknown[]) => void) => void })
      .mockImplementation((...a: unknown[]) => { logs.push(a); });

    const SECRET = 'row value 0821234567 at host db.internal';
    const throwing = {
      from: () => ({
        select: () => ({ in: async () => { throw new TypeError(SECRET); } }),
      }),
    };
    const result = await classifyNarrativeLocality(throwing as never, [shift], ['western_cape']);
    expect(result.get(narrativeKey(shift))).toBe('not_established');

    const payload = logs.find((a) => a[0] === '[agent/context] narrative locality lookup')![1] as Record<string, unknown>;
    expect(JSON.stringify(payload)).not.toContain(SECRET);
    expect(JSON.stringify(payload)).not.toContain('db.internal');
    // The error's CLASS is kept, because that is diagnostic without being data.
    expect(payload.error_kind).toBe('TypeError');
    expect(Object.keys(payload).sort()).toEqual(
      ['error_kind', 'outcome', 'rows_returned', 'sample_ids_requested', 'shifts'].sort());
  });
});

describe('questions that legitimately want these signals keep them', () => {
  it('a national question scopes nothing and separates nothing', async () => {
    const { context, prompt } = await assemble(['src-remote'], NATIONAL_QUESTION);

    expect(context.recent_narratives![0].local_applicability).toBe('not_scoped');
    expect(prompt).not.toContain('NATIONAL WATCHLIST BACKGROUND');
    expect(prompt).not.toContain('PROXY RISK BACKGROUND');
    // The signal is still delivered as ordinary supporting evidence.
    expect(prompt).toContain('Example Party');
    expect(prompt).toContain('negative volume spike');
  });

  it('a national question leaves every article at the ordinary tiering', async () => {
    const { context } = await assemble(['src-remote'], NATIONAL_QUESTION);
    for (const a of context.top_articles) {
      expect(a.geo_focus).toBe('none');
      expect(['relevant', 'recency']).toContain(a.evidence_tier);
    }
  });
});

describe('what the numbers count is stated where they are rendered', () => {
  it('explains article counts, publication counts and magnitude as coverage', async () => {
    const { prompt } = await assemble(['src-local'], PROVINCE_QUESTION);
    // What the numbers COUNT is stated where they render…
    expect(prompt).toMatch(/counts ARTICLES this window against last/);
    expect(prompt).toMatch(/counts distinct PUBLICATIONS/);
    expect(prompt).toMatch(/3 articles from 2 publications is normal/);
    expect(prompt).toMatch(/"magnitude" is a RATIO of those counts, not a count/);
    // …and what they do NOT mean is stated once, in the rules. It used to be in
    // both places, which was the same instruction twice.
    expect(prompt).toMatch(/Coverage counts measure attention, not merit/);
    expect(prompt).toMatch(/Never state or imply a cause for it/);
  });

  it('says nothing about metrics when no narrative was retrieved', async () => {
    const { client } = makeSupabase({
      articles: [localReport],
      entities: [{ id: PARTY, name: 'Example Party' }],
      watchlist: [{ entity_id: PARTY, name: 'Example Party' }],
      narratives: [],
    });
    const context = await buildAgentContext('client-1', PROVINCE_QUESTION, client as never);
    const prompt = buildSystemPrompt(context, [], 'query', 1_000);
    expect(prompt).not.toMatch(/counts ARTICLES this window against last/);
    expect(prompt).toContain('No recent narrative shifts detected.');
  });
});
