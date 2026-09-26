import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installNetworkTrap, makeSupabase, networkAttempts, type SynthArticle } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// MUNICIPAL REPORTING MUST OUTRANK GEOGRAPHY FOR A LOCAL-GOVERNMENT QUESTION.
//
// "What local government issues are being reported in <province> today?"
// ranked a council's housing decision below a blood-donation appeal in every
// province tried. The appeal scored on the province's name repeated in its
// headline and first sentence; the council story matched none of "local",
// "government", "issues" or "reported", because municipal reporting is written
// as "council", "mayoral committee", "ward" — not as the question's words. In
// Gauteng and KwaZulu-Natal it scored zero, fell out of the local tier and was
// cut before the eight-candidate limit.
//
// PIPELINE tests: they fix what reaches the assembled request and where it came
// from. No provider is called, no schema is touched, nothing is written.
// ---------------------------------------------------------------------------

const providerCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock('@/lib/ai/deepseek', () => ({
  callDeepSeek: async () => { providerCalls.count += 1; throw new Error('PROVIDER_CALL_IN_PIPELINE_TEST'); },
}));
vi.mock('@/lib/knowledge/search', async (io) => ({
  ...await io<typeof import('@/lib/knowledge/search')>(),
  searchKnowledgeBaseHybrid: async () => ({ results: [], sources: [] }),
  searchPmgContent: async () => [],
}));
// Empty by default, so terms come from the question alone; a test can supply
// the extractor's output where term order decides what the ladder can reach.
const extracted = vi.hoisted(() => ({ keywords: '' }));
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async () => extracted.keywords }));
import {
  buildAgentContext, scoreTermOverlap, scoreMunicipalSignal, asksAboutLocalGovernment, ARTICLE_EXCERPT_MAX_CHARS,
} from '@/lib/ai/agent-context';
import { buildSystemPrompt, FINAL_INPUT_TOKEN_BUDGET } from '@/lib/ai/agent-prompt';

const NOW = Date.parse('2026-06-01T12:00:00Z');
const row = (id: string, title: string, content: string, provinces: string[] | string, hours: number): SynthArticle => ({
  id, ev: id, title, content, summary: null, source_name: 'Test Wire', platform: 'rss',
  published_at: new Date(NOW - hours * 3_600_000).toISOString(),
  created_at: new Date(NOW - hours * 3_600_000).toISOString(),
  url: `https://example.test/${id}`, province_tags: Array.isArray(provinces) ? provinces : [provinces], entity_mentions: [],
} as SynthArticle);

const geographyOnly = (province: string, code: string, n: number, hoursFrom = 0) =>
  Array.from({ length: n }, (_, i) => row(
    `other-${i}`, `${province} blood donation appeal ${i}`,
    `${province} residents were urged to donate blood. ${'The service needs more donors. '.repeat(30)}`,
    code, hoursFrom + i / 10,
  ));

const council = (city: string, code: string, hours = 8) => row('council', `${city} land approved for housing`,
  `${city} council approved a housing plan. The mayoral committee published the decision. ${'Residents can inspect the plan. '.repeat(25)}`,
  code, hours);

/** Reportable evidence in the order it was rendered: each passage bound to the
 *  line naming its source, date and URL. */
function reportable(prompt: string) {
  const m = /^CURRENT ARTICLES[^\n]*:\n/m.exec(prompt);
  if (!m) return [];
  const rest = prompt.slice(m.index + m[0].length);
  const end = rest.search(/\n\n[A-Z][A-Z0-9 &/_()-]{3,70}[(:]/);
  const lines = (end === -1 ? rest : rest.slice(0, end)).split('\n');
  const out: Array<{ title: string; source: string; date: string; url: string; passage: string }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].startsWith('- title:')) continue;
    const ex = /^ {2}excerpt: "([\s\S]*?)"(?: \[truncated\])?$/.exec(lines[i + 1] ?? '');
    if (!ex) continue;
    const field = (k: string) => (new RegExp(`${k}: ([^;]+)`).exec(lines[i]) ?? [])[1] ?? '';
    out.push({
      title: (/^- title: "([^"]*)"/.exec(lines[i]) ?? [])[1] ?? '',
      source: field('source_name'), date: field('date'),
      url: (/url: (\S+)/.exec(lines[i]) ?? [])[1] ?? '', passage: ex[1],
    });
  }
  return out;
}

/** Relevance-leg queries are the article reads that carry an or() filter. */
const relevanceQueries = (log: string[]) => log.filter((l) => l.startsWith('articles[') && /(^|[,[])or([,\]]|$)/.test(l)).length;

beforeEach(() => {
  providerCalls.count = 0;
  installNetworkTrap(); vi.useFakeTimers(); vi.setSystemTime(NOW);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('a local-government question ranks municipal reporting first', () => {
  it.each([
    ['Western Cape', 'Cape Town', 'western_cape'],
    ['Gauteng', 'Pretoria', 'gauteng'],
    ['KwaZulu-Natal', 'Durban', 'kwazulu_natal'],
  ])('keeps municipal reporting ahead of geography-only matches in %s', async (province, city, code) => {
    const articles = [...geographyOnly(province, code, 12), council(city, code)];
    const { client, log } = makeSupabase({ articles });
    const context = await buildAgentContext('client-1', `What local government issues are being reported in ${province} today?`, client as never);

    // It survives retrieval, as local reporting judged by its own lead.
    const target = context.top_articles.find((a) => a.id === 'council');
    expect(target, 'municipal article must survive buildAgentContext').toBeDefined();
    expect(target!.geo_focus).toBe('primary');
    expect(target!.evidence_tier).toBe('local');

    // It outranks every geography-only article, not just the first.
    for (const other of context.top_articles.filter((a) => a.id !== 'council')) {
      expect(target!.relevance_score!).toBeGreaterThan(other.relevance_score!);
    }

    // It reaches the request FIRST, as a passage, attached to its provenance.
    const result = buildSystemPrompt(context, [], 'query', 2000);
    const passages = reportable(result);
    expect(passages[0], 'the municipal passage leads the reportable evidence').toBeDefined();
    expect(passages[0].url).toBe('https://example.test/council');
    expect(passages[0].passage.startsWith(`${city} council approved a housing plan.`)).toBe(true);
    expect(passages[0].title).toBe(`${city} land approved for housing`);
    expect(passages[0].source).toBe('Test Wire');
    expect(passages[0].date).toBe(new Date(NOW - 8 * 3_600_000).toISOString());
    expect(Math.ceil(result.length / 4) + 500).toBeLessThanOrEqual(FINAL_INPUT_TOKEN_BUDGET);

    // Nothing outside the pipeline was touched.
    expect(networkAttempts()).toEqual([]);
    expect(providerCalls.count).toBe(0);
    // Operation names, not column names: "order:updated_at" is a read.
    expect(log.some((l) => /[[,](insert|update|upsert|delete)([,\]:]|$)/.test(l))).toBe(false);
    expect(log.every((l) => /^[a-z_]+\[select/.test(l))).toBe(true);
    expect(relevanceQueries(log)).toBeLessThanOrEqual(4);
  });
});

describe('municipal wording does not confer locality', () => {
  it('keeps a wrong-province council story out of local evidence', async () => {
    // Tagged western_cape by a passing mention at its foot, which is exactly how
    // such stories acquire the tag. Its lead is about KwaZulu-Natal.
    const elsewhere = row('elsewhere', 'uMhlathuze ward councillor briefs residents',
      `A KwaZulu-Natal ward councillor told the municipal council about sewer failures. ${'Residents raised service delivery complaints. '.repeat(20)} Related: a Cape Town ward story.`,
      ['kwazulu_natal', 'western_cape'], 1);
    const articles = [...geographyOnly('Western Cape', 'western_cape', 12), council('Cape Town', 'western_cape'), elsewhere];
    const { client } = makeSupabase({ articles });
    const context = await buildAgentContext('client-1', 'What local government issues are being reported in the Western Cape today?', client as never);

    const wrong = context.top_articles.find((a) => a.id === 'elsewhere')!;
    expect(wrong.geo_focus).toBe('incidental');
    expect(wrong.evidence_tier).not.toBe('local');
    expect((wrong.excerpt ?? '').length).toBeLessThanOrEqual(ARTICLE_EXCERPT_MAX_CHARS);

    const passages = reportable(buildSystemPrompt(context, [], 'query', 2000));
    expect(passages[0].url).toBe('https://example.test/council');
    const wrongAt = passages.findIndex((p) => p.url === 'https://example.test/elsewhere');
    expect(wrongAt === -1 || wrongAt > 0).toBe(true);
  });
});

describe('the retrieval cap', () => {
  it('keeps a term-matched answer reachable when the municipal tier also finds rows', async () => {
    // A specific local-government question whose answering report uses none of
    // the municipal cue words. The question's own terms reach it; the municipal
    // tier finds other council stories. Returning on the municipal tier's first
    // rows used to skip the term tiers, leaving the answering report behind the
    // fifty-row recency cap.
    extracted.keywords = 'mbombela water crisis councillors';
    try {
      const councils = ['Emalahleni', 'Govan Mbeki', 'Steve Tshwete'].map((town, i) => row(
        `council-${i}`, `${town} council approves budget`,
        `Mpumalanga: the ${town} council approved its budget. The mayor tabled the plan. ${'Ratepayers can comment. '.repeat(20)}`,
        'mpumalanga', 7 + i,
      ));
      const answer = row('crisis', 'Mbombela water crisis deepens as residents march',
        `Residents of Mbombela in Mpumalanga marched over the water crisis on Monday. Taps have been dry for nine days. ${'Tankers are delayed. '.repeat(20)}`,
        'mpumalanga', 12);
      const articles = [...geographyOnly('Mpumalanga', 'mpumalanga', 55), ...councils, answer];
      const { client, log } = makeSupabase({ articles });
      const context = await buildAgentContext('client-1', 'What are councillors saying about the Mbombela water crisis today?', client as never);

      const found = context.top_articles.find((a) => a.id === 'crisis');
      expect(found, 'the answering report must survive the recency cap').toBeDefined();
      expect(found!.question_relevant).toBe(true);
      // The municipal reporting is still retrieved alongside it.
      expect(context.top_articles.filter((a) => (a.id ?? '').startsWith('council-') && a.question_relevant)).toHaveLength(3);
      expect(relevanceQueries(log)).toBeLessThanOrEqual(4);
    } finally {
      extracted.keywords = '';
    }
  });

  it('reaches a municipal article older than fifty newer geography-only articles', async () => {
    // The recency leg returns the fifty newest rows; this article is the
    // fifty-first. Only the relevance leg can bring it back, within its cap.
    const articles = [...geographyOnly('Western Cape', 'western_cape', 55), council('Cape Town', 'western_cape', 20)];
    const { client, log } = makeSupabase({ articles });
    const context = await buildAgentContext('client-1', 'What local government issues are being reported in the Western Cape today?', client as never);

    const target = context.top_articles.find((a) => a.id === 'council');
    expect(target, 'must survive the fifty-row recency cap').toBeDefined();
    expect(target!.question_relevant).toBe(true);
    expect(context.top_articles.length).toBeLessThanOrEqual(50);
    expect(relevanceQueries(log)).toBeLessThanOrEqual(4);

    const passages = reportable(buildSystemPrompt(context, [], 'query', 2000));
    expect(passages[0].url).toBe('https://example.test/council');
    expect(passages[0].passage.startsWith('Cape Town council approved a housing plan.')).toBe(true);
  });
});

describe('questions that did not ask about local government keep their ranking', () => {
  /** The previous scorer, kept here only to prove equivalence where no word
   *  fragment is involved. */
  const substringScore = (a: { title: string; content: string }, terms: string[]) => terms.reduce((s, t) =>
    s + (a.title.toLowerCase().includes(t) ? 2 : 0) + (a.content.toLowerCase().includes(t) ? 1 : 0), 0);

  it('scores a national question exactly as before, municipal wording included', async () => {
    const articles = [
      row('budget-a', 'Budget debate stalls in Parliament', 'Members debated the budget vote late into the night.', [], 2),
      row('budget-b', 'Treasury defends budget cuts', 'The Treasury said the budget cuts protect spending.', [], 1),
      row('council-n', 'City council approves tariff increase', 'The municipal council approved higher tariffs. The mayor defended the budget.', [], 3),
      row('other-n', 'Rugby side names new captain', 'The coach named a captain for the tour.', [], 0.5),
    ];
    const question = 'What budget debates are being reported this week?';
    expect(asksAboutLocalGovernment(question)).toBe(false);
    const { client } = makeSupabase({ articles });
    const context = await buildAgentContext('client-1', question, client as never);
    const terms = ['budget', 'debates', 'reported', 'week'];

    for (const a of context.top_articles) {
      const source = articles.find((x) => x.id === a.id)!;
      expect(a.geo_focus).toBe('none');
      expect(a.relevance_score, `${a.id} keeps its previous score`).toBe(substringScore({ title: source.title, content: source.content ?? '' }, terms));
    }
    // The council story gets no municipal lift on a question that did not ask for one.
    expect(context.top_articles.find((a) => a.id === 'council-n')!.relevance_score)
      .toBeLessThan(context.top_articles.find((a) => a.id === 'budget-a')!.relevance_score!);
  });

  it('leaves a broad provincial question on its existing order', async () => {
    const question = 'What is happening in the Western Cape today?';
    expect(asksAboutLocalGovernment(question)).toBe(false);
    const articles = [...geographyOnly('Western Cape', 'western_cape', 3), council('Cape Town', 'western_cape')];
    const { client } = makeSupabase({ articles });
    const context = await buildAgentContext('client-1', question, client as never);
    const blood = context.top_articles.find((a) => a.id === 'other-0')!;
    const target = context.top_articles.find((a) => a.id === 'council')!;
    expect(blood.relevance_score).toBe(6);
    expect(target.relevance_score).toBe(3);
  });

  it('recognises local-government intent only from explicit wording', () => {
    for (const q of [
      'What local government issues are being reported in the Western Cape today?',
      'Which municipalities are failing on water?',
      'Any service delivery protests in Gauteng?',
      'What are ward councillors saying?',
      'What did the mayor announce?',
    ]) expect(asksAboutLocalGovernment(q), q).toBe(true);
    for (const q of [
      'What is the government doing about load shedding?',
      'What is happening locally in Durban?',
      'What is the National Council of Provinces debating?',
      'Give me the latest developments',
    ]) expect(asksAboutLocalGovernment(q), q).toBe(false);
  });
});

describe('word-aware matching', () => {
  it('does not find a province inside another word', () => {
    const maternity = { title: 'Antenatal clinic reopens', content: 'An antenatal service in a mountain landscape reopened.', summary: null };
    expect(scoreTermOverlap(maternity, ['natal', 'cape'])).toBe(0);
    const capeTown = { title: 'Cape Town repairs', content: 'Cape Town crews repaired the line.', summary: null };
    expect(scoreTermOverlap(capeTown, ['cape'])).toBe(3);
    // Word-start matching keeps the inflections the old match relied on.
    expect(scoreTermOverlap({ title: 'Governments meet', content: '', summary: null }, ['government'])).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Remaining ranking risks, as bounded synthetic cases.
//
// Municipal cues rank municipal reporting ahead of geography-only reporting on
// a local-government question. Two things that ordering must not do: bury the
// report that answers a NARROW local-government question because it uses none
// of the cue words, and refuse municipal standing to a municipality acting
// under its institutional name. A municipality named only by its place name is
// a recorded limitation, not a case this ranking claims to solve.
// ---------------------------------------------------------------------------

describe('remaining ranking risks', () => {
  /** Generic council reporting, long enough to fill its 1,000-character passage. */
  const longCouncil = (id: string, town: string, province: string, code: string, hours: number) => row(
    id, `${town} council approves budget`,
    `The ${town} council in ${province} approved its annual budget. The mayor tabled the plan. ${'Ratepayers may comment on the schedule of charges. '.repeat(40)}`,
    code, hours,
  );

  it('a narrow local-government question still delivers the report that answers it, ahead of generic council wording', async () => {
    // The question names a subject (Mbombela water crisis); the answering
    // report uses none of the municipal cue words, and three unrelated council
    // budgets use several. The budgets must not take every passage.
    extracted.keywords = 'mbombela water crisis councillors';
    try {
      const councils = ['Emalahleni', 'Govan Mbeki', 'Steve Tshwete'].map((town, i) => longCouncil(`council-${i}`, town, 'Mpumalanga', 'mpumalanga', 7 + i));
      const answer = row('crisis', 'Mbombela water crisis deepens as residents march',
        `Residents of Mbombela in Mpumalanga marched over the water crisis on Monday. Taps have been dry for nine days. ${'Tankers are delayed and schools closed early. '.repeat(20)}`,
        'mpumalanga', 12);
      const { client } = makeSupabase({ articles: [...geographyOnly('Mpumalanga', 'mpumalanga', 20), ...councils, answer] });
      const context = await buildAgentContext('client-1', 'What are councillors saying about the Mbombela water crisis today?', client as never);
      const passages = reportable(buildSystemPrompt(context, [], 'query', 2000));
      expect(passages.map((p) => p.url)).toContain('https://example.test/crisis');
      expect(passages[0]!.url).toBe('https://example.test/crisis');
      expect(passages[0]!.passage.startsWith('Residents of Mbombela in Mpumalanga marched over the water crisis')).toBe(true);
    } finally {
      extracted.keywords = '';
    }
  });

  it('a municipality acting under its institutional name counts as municipal reporting', async () => {
    // "The City of Cape Town is running a trial" is a municipality acting; it
    // says neither "council" nor "municipality". It must rank with municipal
    // reporting, above the province's geography-only stories, and reach the
    // request with its passage. Which of several municipal stories wins the
    // passage budget is a tie-break recorded in RANKING-POLICY, not this test.
    const budget = longCouncil('council', 'Stellenbosch', 'the Western Cape', 'western_cape', 7);
    const city = row('city', 'Cape Town launches food-waste trial',
      `The City of Cape Town is running a food-waste diversion trial at the Woodstock drop-off facility in the Western Cape. Residents can sign up for containers. ${'The pilot runs until March and results decide any expansion. '.repeat(30)}`,
      'western_cape', 5);
    const { client } = makeSupabase({ articles: [...geographyOnly('Western Cape', 'western_cape', 20), budget, city] });
    const context = await buildAgentContext('client-1', 'What local government issues are being reported in the Western Cape today?', client as never);
    const passages = reportable(buildSystemPrompt(context, [], 'query', 2000));
    const urls = passages.map((p) => p.url);
    expect(urls.slice(0, 2)).toEqual(expect.arrayContaining(['https://example.test/council', 'https://example.test/city']));
    // Geography-only reporting, if any of it still gets a passage, comes after both.
    expect(urls.findIndex((u) => u.includes('/other-'))).not.toBeLessThan(2);
  });

  it('recognises institutional forms, not place names: "City of", "Metro", never a bare municipality name', () => {
    const signal = (title: string, content: string) => scoreMunicipalSignal({ title, content, summary: null });
    expect(signal('Cape Town launches trial', 'The City of Cape Town is running a trial.')).toBeGreaterThan(0);
    expect(signal('Tshwane upgrades water systems', 'The Tshwane Metro launched telemetry to track usage.')).toBeGreaterThan(0);
    expect(signal('Station schedule', 'Metro FM announced a new breakfast host.')).toBe(0);
    expect(signal('Commuters stranded', 'Metrorail cancelled trains on the central line.')).toBe(0);
    expect(signal('A city of contrasts', 'It is a city of contrasts, the report said.')).toBe(0);
    // LIMITATION, recorded: a municipality named only by its place name earns no
    // municipal signal. Place names are not cues by design, so this reporting
    // ranks by overlap and recency alone, as it did before municipal ranking.
    expect(signal('eThekwini approves new water charges', 'eThekwini approved new water charges for 2026.')).toBe(0);
  });
});
