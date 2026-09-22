import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { installNetworkTrap, makeSupabase, type SynthArticle, type Ev } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// SOURCE EVIDENCE vs DERIVED ANNOTATION.
//
// An answer stated that a named mayor was "the key entity associated with this
// unrest, facing negative sentiment". Its only basis was an evidence line
// reading `entity_mentions: <name> sentiment=-0.25` on an article whose body had
// been dropped for budget — and whose 2,764 characters never mentioned him. The
// classifier's association and score were read as something the publication had
// reported.
//
// These tests fix the CONTRACT: what the assembled request presents as coming
// from a source, and what it presents as an OpenPulse annotation. They do not
// and cannot guarantee that a model honours the distinction. That is a live
// question.
//
// Synthetic corpus throughout: no acceptance name, id or question wording.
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

import { buildAgentContext } from '@/lib/ai/agent-context';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';

const NOW = Date.parse('2026-05-20T09:00:00.000Z');
const ago = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
const OFFICIAL = 'ent-official';
const OFFICIAL_NAME = 'Mayor Example';

const make = (o: {
  id: string; title: string; content: string; hours: number;
  mentions?: unknown[]; tags?: string[];
}): SynthArticle => ({
  id: o.id, ev: o.id as Ev, title: o.title, content: o.content, summary: null,
  source_name: 'Wire', platform: 'rss',
  published_at: ago(o.hours), created_at: ago(o.hours),
  url: `https://pub.example/${o.id}`,
  issue_categories: [], dominant_themes: [],
  entity_mentions: o.mentions ?? [], province_tags: o.tags ?? [],
} as SynthArticle);

const QUESTION = 'What municipal service issues are being reported in the Western Cape today?';

/** Entity metadata names an official; the text never does. */
const PROTEST = make({
  id: 'protest', hours: 2,
  title: 'Protesters block Cape Town roads, demanding electricity',
  content: 'Residents of an informal settlement blocked roads with burning tyres this morning. '.repeat(12),
  mentions: [{ entity_id: OFFICIAL, entity_name: OFFICIAL_NAME, sentiment_score: -0.25 }],
  tags: ['western_cape'],
});

/** Three higher-ranked local articles take the excerpt budget, so PROTEST
 *  survives the article trim with nothing left to render — the live shape. */
const BULK = Array.from({ length: 3 }, (_, i) => make({
  id: `bulk-${i}`, hours: 1,
  title: `Western Cape local government service issues reported ${i}`,
  content: 'Local government service issues reported across the Western Cape municipality. '.repeat(30),
  tags: ['western_cape'],
}));

/** The official is named in the TEXT as well as the metadata, and its excerpt
 *  survives. Legitimate attribution must keep working. */
const ATTRIBUTED = make({
  id: 'attributed', hours: 3,
  title: `Western Cape local government service issues: ${OFFICIAL_NAME} responds`,
  content: `${OFFICIAL_NAME} said the municipality would restore the service within a week. `.repeat(14),
  mentions: [{ entity_id: OFFICIAL, entity_name: OFFICIAL_NAME, sentiment_score: -0.1 }],
  tags: ['western_cape'],
});

async function assemble(articles: SynthArticle[], requestType: 'query' | 'morning_brief' = 'query') {
  const { client } = makeSupabase({ articles, entities: [{ id: OFFICIAL, name: OFFICIAL_NAME }] });
  const context = await buildAgentContext('client-1', QUESTION, client as never);
  const prompt = buildSystemPrompt(context, [], requestType, 1_000);
  // An evidence item spans its title line plus the indented excerpt line that
  // follows it, so both must be read together.
  const lineFor = (title: string) => {
    const lines = prompt.split('\n');
    const i = lines.findIndex((l) => l.startsWith(`- title: "${title}`));
    if (i === -1) return undefined;
    const block = [lines[i]];
    for (let j = i + 1; j < lines.length && lines[j].startsWith('  '); j += 1) block.push(lines[j]);
    return block.join('\n');
  };
  const lineForRecord = (id: string) => {
    const lines = prompt.split('\n');
    const i = lines.findIndex((l) => l.includes(`record_id: ${id}`));
    if (i === -1) return undefined;
    const block = [lines[i]];
    for (let j = i + 1; j < lines.length && lines[j].startsWith('  '); j += 1) block.push(lines[j]);
    return block.join('\n');
  };
  return { context, prompt, lineFor, lineForRecord };
}

beforeEach(() => {
  installNetworkTrap();
  vi.useFakeTimers(); vi.setSystemTime(NOW);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('an article with no rendered body carries no derived annotation', () => {
  it('does not name an official whose name comes only from entity metadata', async () => {
    const { lineFor, lineForRecord, prompt } = await assemble([...BULK, PROTEST]);
    const line = lineForRecord(PROTEST.id)!;

    expect(line, 'the article must still be listed').toBeTruthy();
    expect(lineFor(PROTEST.title), 'listed by identifier, not by headline').toBeUndefined();
    expect(prompt).not.toContain(PROTEST.title);
    expect(line).not.toMatch(/excerpt: "/);              // no PASSAGE rendered
    expect(line).toMatch(/excerpt: omitted for budget/);  // and it says why
    expect(line, 'no official named on a body-less line').not.toContain(OFFICIAL_NAME);
    expect(line, 'no sentiment score either').not.toMatch(/sentiment=/);
    expect(line).toContain('derived_entities: withheld');

    // The body genuinely never names them — the association is the classifier's.
    expect(PROTEST.content).not.toContain(OFFICIAL_NAME);
    // And the prompt says what derived_ fields are.
    expect(prompt).toMatch(/derived_ fields are classifier output/);
  });

  it('marks a proxy-risk candidate built from that annotation as derived', async () => {
    const { context, prompt } = await assemble([...BULK, PROTEST]);

    // Assert the candidate EXISTS before asserting anything about how it reads.
    // Guarding the check behind `if (proxy)` let this pass without exercising
    // proxy rendering at all, which is the failure mode it exists to catch.
    const fromAnnotation = (context.proxy_risk_candidates ?? [])
      .filter((c) => c.entity_name === OFFICIAL_NAME && c.derived_signal);
    expect(fromAnnotation.length, 'the annotation must produce a proxy candidate').toBeGreaterThan(0);

    const proxy = prompt.split('\n').find((l) => l.startsWith(`- entity_name: ${OFFICIAL_NAME}`));
    expect(proxy, 'and that candidate must be rendered').toBeTruthy();
    expect(proxy!).toMatch(/\[DERIVED — annotation, not a statement from the cited source/);

    // …and nowhere does the raw score ride beside the name as if reported.
    expect(prompt).not.toMatch(new RegExp(`${OFFICIAL_NAME}[^\\n]*sentiment=-0\\.25`));
  });
});

describe('a surviving excerpt keeps its annotations, labelled', () => {
  it('renders derived fields beside a passage and marks them derived', async () => {
    const { lineFor } = await assemble([ATTRIBUTED]);
    const line = lineFor(ATTRIBUTED.title)!;

    expect(line).toMatch(/excerpt: "/);
    expect(line).toContain('derived_entities:');
    expect(line).toContain('derived_entity_sentiment:');
    expect(line).toContain(OFFICIAL_NAME);
    // The name is not only in the annotation — the passage says it too.
    expect(line).toMatch(new RegExp(`excerpt: "[^"]*${OFFICIAL_NAME}`));
  });

  it('never labels them as anything other than derived', async () => {
    const { prompt } = await assemble([ATTRIBUTED]);
    expect(prompt).not.toMatch(/^- title:[^\n]*; entities: /m);
    expect(prompt).not.toMatch(/^- title:[^\n]*; entity_mentions: /m);
  });
});

describe('the risk-answer structure is scoped to risk questions', () => {
  // Consolidating the proxy-risk rules dropped the scope from this structure:
  // it read "when no explicit risk_score exists, answer in exactly this
  // structure", and no ordinary request has a risk_score, so every reporting
  // and factual question was being told to announce a missing metric and offer
  // a proxy risk read nobody asked for.

  it('states the restriction explicitly rather than leaving it implied', async () => {
    const { prompt } = await assemble([ATTRIBUTED]);

    // The trigger is the REQUEST asking for risk, named in the rule itself.
    // The trigger is the REQUEST asking for risk. The rule names the question
    // types once, on the line above, and this one binds to them explicitly.
    expect(prompt).toMatch(/For highest risk score, risk score today, riskiest entity and top risk entity questions/);
    expect(prompt).toMatch(/For THOSE risk questions only, when no explicit risk_score exists/);
    // …and the absence of a score is ruled out as a trigger in its own right.
    expect(prompt).toMatch(/A missing score is not a trigger/);
    expect(prompt).toMatch(/do not use that structure, announce the missing metric, or offer a proxy risk read/);

    // The unscoped form must be gone, not merely qualified somewhere later.
    expect(prompt).not.toContain('- When no explicit risk_score exists, answer in exactly this structure:');
  });

  it('still carries the proxy label and missing-score disclosure a risk question needs', async () => {
    const { prompt } = await assemble([ATTRIBUTED]);

    // Both exact strings a genuine risk question must be able to emit.
    expect(prompt).toContain('I do not have an explicit risk_score metric in the retrieved context.');
    expect(prompt).toContain('PROXY RISK READ, NOT A FORMAL RISK SCORE');
    // And the sourcing constraint that goes with them.
    expect(prompt).toMatch(/Proxy risk comes only from PROXY RISK CANDIDATES/);
    expect(prompt).toContain('No proxy risk candidates found in the selected OpenPulse time window.');
  });

  it('reports the missing metric in diagnostics without demanding the structure', async () => {
    // The context still says there is no risk score. That is a fact about the
    // evidence, not an instruction about the answer's shape.
    const { prompt } = await assemble([ATTRIBUTED]);
    expect(prompt).toContain('risk_score_available=false');
    expect(prompt).toMatch(/is NOT a risk question/);
  });
});

describe('the instructions carry the evidence boundary without contradicting themselves', () => {
  it('states that a citation is provenance, not corroboration', async () => {
    const { prompt } = await assemble([ATTRIBUTED]);
    expect(prompt).toMatch(/A citation is provenance, not corroboration/);
    expect(prompt).toMatch(/needs a passage saying so/);
    expect(prompt).toMatch(/Keep the source's verb and hedge/);
  });

  it('does not instruct comparative ranking on a reporting question', async () => {
    const { prompt } = await assemble([ATTRIBUTED]);
    expect(prompt).toMatch(/Do not call a story dominant, biggest or most significant/);
    // The contradicting command is gone, not merely overridden by a later rule.
    expect(prompt).not.toMatch(/Lead with the most important insight/);
    expect(prompt).toMatch(/Lead with what answers the question/);
  });

  it('keeps explicit analytical workflows, with their ranking claim scoped', async () => {
    const brief = await assemble([ATTRIBUTED], 'morning_brief');
    // The workflow survives…
    expect(brief.prompt).toMatch(/open with one substantial development/);
    // …without an unconditional claim that the opening item is the biggest.
    expect(brief.prompt).not.toMatch(/open with the single biggest development/);
    expect(brief.prompt).toMatch(/structural choice, not a claim about its rank/);
    // Entity sentiment stays available, and stays labelled derived.
    expect(brief.prompt).toMatch(/Sentiment direction and narrative are DERIVED SIGNALS/);
  });
});
