import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { installNetworkTrap, makeSupabase, type SynthArticle, type Ev } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// A HEADLINE IS NOT A REPORT.
//
// An answer described "social unrest over power outages" and protesters
// "demanding electricity restoration". Its only basis was one line: a title
// reading "Protesters block Cape Town roads, demanding electricity", on an
// article whose passage had been shed. The article — never seen — describes an
// informal settlement demanding FIRST-TIME connections, and contains neither
// "outage" nor "restoration" in 2,764 characters. The headline sat in CURRENT
// ARTICLES formatted exactly like the reports that carried passages.
//
// These fix the CONTRACT: what the assembled request presents as reportable,
// and what it presents as a pointer. They do not and cannot guarantee that a
// model honours the difference.
//
// Synthetic sources throughout; no acceptance article, id or wording.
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
const QUESTION = 'What municipal service issues are being reported in the Western Cape today?';

const make = (o: { id: string; title: string; content: string; hours: number; tags?: string[] }): SynthArticle => ({
  id: o.id, ev: o.id as Ev, title: o.title, content: o.content, summary: null,
  source_name: 'Wire', platform: 'rss',
  published_at: ago(o.hours), created_at: ago(o.hours),
  url: `https://pub.example/${o.id}`,
  issue_categories: [], dominant_themes: [], entity_mentions: [],
  province_tags: o.tags ?? [],
} as SynthArticle);

/** Its title says only that electricity is being demanded. Its body — which the
 *  budget will drop — says the demand is for a FIRST-TIME connection. */
const DEMAND_HEADLINE = make({
  id: 'demand', hours: 2,
  title: 'Protesters block Cape Town roads, demanding electricity',
  content: 'Residents of an informal settlement have never been connected to the grid and are demanding '
    + 'a first-time supply from the municipality. '.repeat(10),
  tags: ['western_cape'],
});

/** Higher-ranked local reporting that consumes the excerpt budget. */
const BULK = Array.from({ length: 3 }, (_, i) => make({
  id: `bulk-${i}`, hours: 1,
  title: `Western Cape local government service issues reported ${i}`,
  content: 'Local government service issues reported across the Western Cape municipality. '.repeat(30),
  tags: ['western_cape'],
}));

/** Small enough to keep its passage: the distinction survives to the request. */
const ACCESS_WITH_PASSAGE = make({
  id: 'access', hours: 3,
  title: 'Western Cape municipal service issues reported in Stellenbosch',
  content: 'Stellenbosch municipal service issues reported: residents are asking for a first-time '
    + 'electricity connection, not restoration of an existing supply. ',
  tags: ['western_cape'],
});

async function assemble(articles: SynthArticle[], question = QUESTION) {
  const { client } = makeSupabase({ articles, entities: [] });
  const context = await buildAgentContext('client-1', question, client as never);
  const prompt = buildSystemPrompt(context, [], 'query', 1_000);
  const lines = prompt.split('\n');
  const sectionAt = (i: number) => {
    if (i === -1) return '(absent)';
    for (let j = i; j >= 0; j -= 1) {
      if (/^[A-Z][A-Z0-9 &/_-]{3,60}\s*[(:]/.test(lines[j])) return lines[j].split(' (')[0].replace(':', '');
    }
    return '(no section)';
  };
  const sectionOf = (title: string) => sectionAt(lines.findIndex((l) => l.startsWith(`- title: "${title}`)));
  // A record with no passage is listed by record_id; its headline is withheld.
  const sectionOfRecord = (id: string) => sectionAt(lines.findIndex((l) => l.includes(`record_id: ${id}`)));
  return { context, prompt, lines, sectionOf, sectionOfRecord };
}

beforeEach(() => {
  installNetworkTrap();
  vi.useFakeTimers(); vi.setSystemTime(NOW);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('a headline with no passage cannot supply reportable evidence', () => {
  it('is separated from the reports rather than listed among them', async () => {
    const { prompt, sectionOf, sectionOfRecord } = await assemble([...BULK, DEMAND_HEADLINE]);

    expect(sectionOfRecord(DEMAND_HEADLINE.id)).toBe('RETRIEVED WITHOUT PASSAGE');
    expect(sectionOf(DEMAND_HEADLINE.title)).toBe('(absent)');
    expect(sectionOf(BULK[0].title)).toBe('CURRENT ARTICLES');
    expect(prompt).toMatch(/RETRIEVED WITHOUT PASSAGE \(\d+ current, \d+ historical; identifiers only, not reportable\)/);
    expect(prompt).toMatch(/No text from these reached this request/);
  });

  it('supplies no outage or restoration evidence, because its body never arrived', async () => {
    const { prompt } = await assemble([...BULK, DEMAND_HEADLINE]);

    // Not even the title reaches a reporting request: the record arrives as an
    // identifier, because an answer reported a headline despite the label…
    expect(prompt).toContain(`record_id: ${DEMAND_HEADLINE.id}`);
    expect(prompt).not.toContain(DEMAND_HEADLINE.title);
    // …and the request carries neither word the failing answer used.
    expect(prompt).not.toMatch(/outage/i);
    expect(prompt).not.toMatch(/restoration/i);
    // The body says what the demand actually is, and it is NOT in the request.
    expect(DEMAND_HEADLINE.content).toMatch(/first-time supply/);
    expect(prompt).not.toContain('first-time supply');
  });

  it('states in the rules that such an item cannot support a claim', async () => {
    const { prompt } = await assemble([...BULK, DEMAND_HEADLINE]);
    expect(prompt).toMatch(/An item under RETRIEVED WITHOUT PASSAGE cannot support one/);
    expect(prompt).toMatch(/a headline is a pointer, not the report/);
  });
});

describe('a surviving passage keeps the distinction it draws', () => {
  it('delivers first-time access as the demand, not restoration', async () => {
    const { prompt, sectionOf } = await assemble([ACCESS_WITH_PASSAGE]);

    expect(sectionOf(ACCESS_WITH_PASSAGE.title)).toBe('CURRENT ARTICLES');
    expect(prompt).toMatch(/first-time\s+electricity connection, not restoration/);
  });

  it('keeps its citation and its derived-annotation separation', async () => {
    const { prompt, lines } = await assemble([ACCESS_WITH_PASSAGE]);
    const i = lines.findIndex((l) => l.startsWith(`- title: "${ACCESS_WITH_PASSAGE.title}`));
    expect(i).toBeGreaterThan(-1);
    // Provenance on the line, passage under it.
    expect(lines[i]).toContain('source_name: Wire');
    expect(lines[i]).toContain('url: https://pub.example/access');
    expect(lines[i + 1]).toMatch(/^ {2}excerpt: "/);
    // Annotations are still labelled derived, never as source text.
    expect(lines[i]).toContain('derived_entities:');
    expect(prompt).not.toMatch(/^- title:[^\n]*; entities: /m);
  });
});

describe('omitted articles stay accounted for', () => {
  it('keeps identifiers, omission reason and counts', async () => {
    const { prompt } = await assemble([...BULK, DEMAND_HEADLINE]);

    // The identifier survives; the URL, whose slug repeats the headline, does not.
    expect(prompt).toMatch(/^- title: withheld \(no passage reached this request\); source_name: Wire; [^\n]*record_id: demand$/m);
    expect(prompt).not.toContain('url: https://pub.example/demand');
    // The reason is stated, and distinguished from "never stored".
    expect(prompt).toMatch(/^ {2}excerpt: omitted for budget \(stored text exists\)$/m);
    // And the counts describe it.
    expect(prompt).toMatch(/excerpts_omitted_for_budget=[1-9]/);
    expect(prompt).toMatch(/current_articles_rendered=[1-9]/);
  });

  it('names it by headline and URL when the request asks which sources were retrieved', async () => {
    const { prompt, sectionOf } = await assemble([...BULK, DEMAND_HEADLINE], 'Which sources reported on Western Cape municipal service issues today?');
    expect(sectionOf(DEMAND_HEADLINE.title)).toBe('RETRIEVED WITHOUT PASSAGE');
    expect(prompt).toContain('url: https://pub.example/demand');
    expect(prompt).toMatch(/Name them only as retrieved sources, never as reporting/);
    // Still no body text.
    expect(prompt).not.toContain('first-time supply');
  });

  it('renders the block even when nothing was omitted, so shedding stays monotonic', async () => {
    const { prompt } = await assemble([ACCESS_WITH_PASSAGE]);
    // Present and empty. If it appeared only once something had been shed, the
    // first shed would pay for the heading and the trim would over-shed.
    expect(prompt).toMatch(/RETRIEVED WITHOUT PASSAGE \(0 current, 0 historical; identifiers only, not reportable\)/);
    expect(prompt).toMatch(/None — every retrieved article below carries a passage\./);
  });
});

describe('the reporting rules bound topic scope and synthesis', () => {
  it('says relevance is not conferred by arriving alongside', async () => {
    const { prompt } = await assemble([ACCESS_WITH_PASSAGE]);
    expect(prompt).toMatch(/Answer only from material about what was asked/);
    expect(prompt).toMatch(/another subject or sphere of government is not made relevant by arriving alongside it/);
  });

  it('says co-occurrence establishes no shared cause or trend', async () => {
    const { prompt } = await assemble([ACCESS_WITH_PASSAGE]);
    expect(prompt).toMatch(/Retrieval connects nothing: two stories arriving together share no cause or trend unless a source says so/);
  });
});
