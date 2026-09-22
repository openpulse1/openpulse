import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { installNetworkTrap, makeSupabase, type SynthArticle, type Ev } from './agent-eval/harness';
import fixture from './fixtures/q3r1-candidates.json';

// ---------------------------------------------------------------------------
// Q3-R1 FAILURE REPRODUCTION — 2026-09-09, session accept-2026-09-09-s4.
//
// Drives the REAL path: buildAgentContext against a mocked database, then
// buildSystemPrompt on the context it returns. Same 24-hour window, same
// province overlap filter, same relevance ladder, same budget trim.
//
// CORPUS. The 62 rows that were eligible at the live request instant:
// province_tags overlapping {western_cape}, published inside the 24 hours
// before 2026-09-09T05:48:24.106Z. Both the intended target (position 21) and
// the intended control (position 7) are in it, so nothing here passes because
// an article was never a candidate — the first test asserts exactly that.
//
// FIDELITY LIMIT, stated rather than glossed. This is NOT a replay of the live
// request. Ingestion continued after it, so the eligible set read back later is
// 62 rows where the live province query reported 50, and the relevance ladder
// consequently selects a different subset than it did live (live: the weather
// alert and the veterinary story; here: the Johannesburg podcast). The
// MECHANISM is reproduced; the exact live selection is not, and no assertion
// here should be read as recovering it. The live selection is evidenced by the
// runtime log, not by this file.
//
// No provider is called. Nothing here speaks to what a model would answer.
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

import { buildAgentContext, ARTICLE_EXCERPT_MAX_CHARS, RELEVANT_ARTICLE_EXCERPT_MAX_CHARS } from '@/lib/ai/agent-context';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';

type Row = {
  id: string; title: string; source_name: string; published_at: string;
  created_at: string; url: string; content: string; summary: string | null;
  province_tags: string[];
};
const rows = fixture as Row[];
const raw = (p: string) => rows.find((r) => r.id.startsWith(p))!;

/** Cape Town Etc / GroundUp — municipal sanitation in Bloekombos and
 *  Wallacedene, SAHRC assessing the City's service delivery. Tagged
 *  ["western_cape"] alone. Genuine Western Cape local government. */
const TARGET = '198505ac';
/** The Citizen — Zille campaigning for the JOHANNESBURG mayoralty. Tagged
 *  ["gauteng","western_cape"] because the text mentions Cape Town once, in
 *  recording that she was Cape Town mayor 2006-2009. */
const CONTROL = '30d4bde2';
/** The Citizen — a weather alert carrying ALL NINE province tags. */
const WEATHER = 'b91a1c8a';

const QUESTION = 'What local government issues are being reported in the Western Cape today?';
const NOW = Date.parse('2026-09-09T05:48:24.106Z');

const toSynth = (r: Row): SynthArticle => ({
  ev: r.id.slice(0, 8) as Ev,
  id: r.id, title: r.title, content: r.content, summary: r.summary,
  source_name: r.source_name, platform: 'rss',
  published_at: r.published_at, created_at: r.created_at, url: r.url,
  issue_categories: [], dominant_themes: [], entity_mentions: [],
  province_tags: r.province_tags,
});

async function assemble() {
  const { client } = makeSupabase({ articles: rows.map(toSynth), entities: [] });
  const context = await buildAgentContext('client-1', QUESTION, client as never);
  const prompt = buildSystemPrompt(context, [], 'query', 2_000);
  const find = (p: string) => context.top_articles.find((a) => (a.id ?? '').startsWith(p))!;
  return { context, prompt, find };
}

beforeEach(() => {
  installNetworkTrap();
  vi.useFakeTimers(); vi.setSystemTime(NOW);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('the reproduction is not vacuous', () => {
  it('resolves the 24-hour window and retrieves BOTH the target and the control', async () => {
    const { context, find } = await assemble();
    expect(context.query_time_window).toBe('24h');
    expect(find(TARGET), 'target must be a candidate').toBeTruthy();
    expect(find(CONTROL), 'control must be a candidate').toBeTruthy();
  });
});

describe('DEFECT 1 — substring conjunction still confers relevance on the wrong articles', () => {
  it('CHANGED: the flag is now topical for a local-government question, and still not geographic', async () => {
    // It used to be a substring conjunction: "local", "government" and
    // "issues" all appeared in a podcast about Johannesburg's mayoralty and
    // not together in the province's own municipal-sanitation reporting, so
    // the podcast matched and the sanitation story did not.
    //
    // For a question that asks about local government, the relevance leg now
    // asks for municipal wording and confirms it on word boundaries. The
    // sanitation story's council now counts. So does the podcast's mayoralty:
    // it is about local government, in the wrong province. The flag says
    // what an article is about, never where — which is why the evidence
    // tier, not the flag, still decides locality.
    const { find } = await assemble();
    expect(find(TARGET).question_relevant, 'sanitation story now matches').toBe(true);
    expect(find(CONTROL).question_relevant, 'Johannesburg mayoralty matches on subject').toBe(true);
    expect(find(CONTROL).evidence_tier, 'and is still not local').toBe('out_of_area');
  });

  it('CORRECTED: geographic focus is judged from the lead, not from tags', async () => {
    const { find } = await assemble();
    // Single-tagged and nine-tagged articles are both judged the same way, by
    // where the province appears rather than by how many tags a row carries.
    expect(find(TARGET).geo_focus, 'lead names only the queried province').toBe('primary');
    expect(find(CONTROL).geo_focus, 'lead is about Johannesburg').toBe('incidental');
    expect(find(WEATHER).geo_focus, 'nine tags, but the headline names the province').toBe('primary');
  });

  it('CORRECTED: the evidence tier separates local reporting from a lexical match', async () => {
    const { find } = await assemble();
    expect(find(TARGET).evidence_tier).toBe('local');
    expect(find(CONTROL).evidence_tier).toBe('out_of_area');
  });
});

describe('DEFECT 2 — the excerpt ceiling followed the lexical flag', () => {
  it('CORRECTED: the wider ceiling follows the evidence tier', async () => {
    // Before: the Johannesburg podcast was cut at 995 characters and the Cape
    // Town sanitation story at 397, in a Western Cape question. Now reversed,
    // because the ceiling follows the role the article can play as evidence.
    const { find } = await assemble();
    const target = (find(TARGET).excerpt ?? '').length;
    const control = (find(CONTROL).excerpt ?? '').length;
    expect(target, 'local reporting gets the wider ceiling').toBeGreaterThan(ARTICLE_EXCERPT_MAX_CHARS);
    expect(target).toBeLessThanOrEqual(RELEVANT_ARTICLE_EXCERPT_MAX_CHARS);
    expect(control, 'out-of-area match keeps the ordinary ceiling').toBeLessThanOrEqual(ARTICLE_EXCERPT_MAX_CHARS);
  });
});

describe('DEFECT 3 — the budget trim evicted every recency-only article', () => {
  it('CORRECTED: what survives is local reporting, asserted by provenance', async () => {
    // Deliberately not asserted by article id. The correction is not "this
    // story wins"; it is that the surviving set is reporting from the province
    // rather than a lexical match from elsewhere. Pinning the acceptance
    // article would test the fixture's ranking, not the behaviour, and would
    // pass for the wrong reason the moment the corpus moved.
    //
    // Honest about what this does NOT establish: the specific Cape Town
    // sanitation story still does not arrive with a passage. Municipal ranking
    // moved it from eighth to fifth of the eight candidates, but its body says
    // "council" twice and nothing else on the cue list, so it scores one
    // municipal family — level with a weather alert that names
    // municipalities. The three passages go to a municipality agreement, a
    // biosphere-reserve visit that mentions a municipality and a council, and a
    // murals project whose councillor and mayoral mentions sit 3,900 characters
    // into the body. Word cues measure mention, not what a story is about;
    // closing that gap lexically would need the synonym list this correction
    // deliberately does not build. This test asserts the property it can check.
    const { context, prompt } = await assemble();
    const rendered = context.top_articles.filter((a) => prompt.includes(a.title));
    expect(rendered.length).toBeGreaterThan(0);
    for (const a of rendered) {
      expect(['primary', 'shared'], `${a.title} must be local reporting`).toContain(a.geo_focus);
    }
    // …and at least one survivor is municipal-government reporting, checked in
    // its delivered PASSAGE rather than by identity.
    const passages = rendered.map((a) => `${a.title} ${a.excerpt ?? ''}`);
    expect(passages.some((t) => /municipalit|municipal|council|by-?law|service delivery|ward|mayor/i.test(t)))
      .toBe(true);
  });

  it('CORRECTED: an out-of-area match cannot monopolise the selection', async () => {
    const { context, prompt } = await assemble();
    const rendered = context.top_articles.filter((a) => prompt.includes(a.title));
    const outOfArea = rendered.filter((a) => a.evidence_tier === 'out_of_area');
    const local = rendered.filter((a) => a.evidence_tier === 'local');
    expect(outOfArea.length).toBeLessThanOrEqual(1);
    expect(local.length).toBeGreaterThan(outOfArea.length);
  });
});

describe('DEFECT 4 — tag count was never the right test', () => {
  it('does not disqualify a nine-tag article whose headline names the province', async () => {
    // Deliberately NOT fixed by counting tags. A national weather warning that
    // names the province in its headline is about that province; a
    // single-tagged article whose only mention is a politician's former job is
    // not. Position decides, so the nine-tag article stays eligible.
    const { find } = await assemble();
    expect(raw(WEATHER).province_tags).toHaveLength(9);
    expect(find(WEATHER).geo_focus).toBe('primary');
  });
});
