import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { installNetworkTrap, makeSupabase, type SynthArticle, type Ev } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// DATELINES ARE NOT LOCATION.
//
// A newsroom dateline says where copy was filed. The gazetteer is role-blind,
// so "JOHANNESBURG -" in front of an Eastern Cape story made that story local
// to a Gauteng question — as article evidence, as narrative-sample locality and
// as proxy-signal applicability, because all three read classifyGeoFocus.
//
// The correction recognises ONE dateline format (a byline timestamp, an
// optional caption of up to 200 characters, an upper-case place of one to three
// words, a spaced hyphen or dash, and a capital, digit or quotation mark) and
// blanks that place inside the already-cut lead. Everything else is untouched.
//
// Synthetic corpus throughout. The "observed-shape" fixtures reproduce the
// layout of stored newsroom copy (title repeated in the body, byline, optional
// photo caption, dateline) with invented wording: no acceptance article, id,
// publisher or reporter is named.
//
// Four audited removals were judged UNCERTAIN, not wrong: the stored text never
// says where those events happened. Their tests assert the behaviour and are
// named as unverified; they are not accuracy gains.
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

import {
  buildAgentContext, classifyGeoFocus, classifyNarrativeLocality, narrativeKey, ARTICLE_EXCERPT_MAX_CHARS,
} from '@/lib/ai/agent-context';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';
import { blankLeadingDateline, findLeadingDateline } from '@/lib/geo/dateline';

const NOW = Date.parse('2026-05-20T09:00:00.000Z');
const ago = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
const BYLINE = 'Reporter Name Wed, 05/20/2026 - 07:10';

type Row = Parameters<typeof classifyGeoFocus>[0];
const row = (content: string, tags: string[], title = 'A headline naming no place'): Row => ({ title, content, summary: null, province_tags: tags });

/** Observed copy layout: title repeated, byline, optional caption, dateline, text. */
function copy(o: { title: string; dateline: string; text: string; caption?: string; dash?: string }): string {
  const caption = o.caption ? o.caption + ' ' : '';
  return `${o.title} ${BYLINE} ${caption}${o.dateline} ${o.dash ?? '-'} ${o.text}`;
}

beforeEach(() => {
  installNetworkTrap();
  vi.useFakeTimers(); vi.setSystemTime(NOW);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('the supported dateline format no longer establishes geography', () => {
  it.each(['-', '–', '—'])('a dateline with "%s" alone does not make the story local', (dash) => {
    const content = `${BYLINE} JOHANNESBURG ${dash} Residents of a coastal town confronted the minister over water.`;
    expect(findLeadingDateline(content)).toMatchObject({ place: 'JOHANNESBURG' });
    expect(classifyGeoFocus(row(content, ['gauteng']), ['gauteng'])).toBe('incidental');
  });

  it('recognises the observed shapes: straight after the byline, after a short caption, a two-word or hyphenated place, a digit or quotation mark next', () => {
    const cases: Array<[string, string]> = [
      [copy({ title: 'Firearms destroyed', dateline: 'JOHANNESBURG', text: '1,787 firearms were destroyed in a neighbouring country.' }), 'JOHANNESBURG'],
      [copy({ title: 'Escapee aided', caption: 'A person named twice in a photo caption here', dateline: 'PRETORIA', text: 'An escapee was re-arrested in another province.' }), 'PRETORIA'],
      [copy({ title: 'Committee delay', dateline: 'CAPE TOWN', text: 'A national committee met virtually and asked for more time.' }), 'CAPE TOWN'],
      [copy({ title: 'Figures confirmed', dateline: 'KWAZULU-NATAL', text: '“We will publish them,” officials said.' }), 'KWAZULU-NATAL'],
    ];
    for (const [content, place] of cases) {
      expect(findLeadingDateline(content)?.place).toBe(place);
      const province = ({ 'KWAZULU-NATAL': 'kwazulu_natal', 'CAPE TOWN': 'western_cape' } as Record<string, string>)[place] ?? 'gauteng';
      expect(classifyGeoFocus(row(content, [province]), [province]), place).toBe('incidental');
    }
  });

  it('applies the caption bound exactly: 200 characters is recognised, 201 is left unchanged', () => {
    const at200 = `${BYLINE} ${'c'.repeat(199)} PRETORIA - An escapee was re-arrested.`;
    const at201 = `${BYLINE} ${'c'.repeat(200)} PRETORIA - An escapee was re-arrested.`;
    expect(findLeadingDateline(at200)).not.toBeNull();
    expect(findLeadingDateline(at201)).toBeNull();
    // The lead window is 400 characters, so both fit; only the bound decides.
    expect(classifyGeoFocus(row(at200, ['gauteng']), ['gauteng'])).toBe('incidental');
    expect(classifyGeoFocus(row(at201, ['gauteng']), ['gauteng'])).toBe('primary');
  });

  it('unverified removal: a report whose text never says where its event happened loses local eligibility (the four audited uncertain cases have this shape) — not an accuracy gain', () => {
    const trial = copy({ title: 'Testimony cut short', caption: 'Accused person named twice in the photo caption', dateline: 'PRETORIA', text: 'The former official took the stand in her own defence this week.' });
    const transfer = copy({ title: 'Midfielder signs', dateline: 'JOHANNESBURG', text: 'A club confirmed the signing of a midfielder on a free transfer.' });
    for (const content of [trial, transfer]) expect(classifyGeoFocus(row(content, ['gauteng']), ['gauteng'])).toBe('incidental');
  });
});

describe('genuine location evidence still counts', () => {
  it('a dateline plus a mention of the place in the text stays local', () => {
    const content = copy({ title: 'Council approves repairs', dateline: 'JOHANNESBURG', text: 'The City of Johannesburg council approved emergency water repairs.' });
    expect(classifyGeoFocus(row(content, ['gauteng']), ['gauteng'])).toBe('primary');
  });

  it('a dateline plus a mention after a long caption stays local (observed shape)', () => {
    const caption = 'A long photo caption about construction that has gone on since an arson attack, repeated as captions often are.';
    const content = copy({ title: 'Trespasser arrested', caption, dateline: 'CAPE TOWN', text: 'Cape Town police opened a trespassing case.' });
    expect(classifyGeoFocus(row(content, ['western_cape']), ['western_cape'])).toBe('primary');
  });

  it('the title still counts, and is the only evidence here', () => {
    const content = `${BYLINE} JOHANNESBURG - Residents queued for water again.`;
    expect(classifyGeoFocus(row(content, ['gauteng'], 'Joburg residents queue for water'), ['gauteng'])).toBe('primary');
    expect(classifyGeoFocus(row(content, ['gauteng'], 'Residents queue for water'), ['gauteng'])).toBe('incidental');
  });

  it('another province named in a dateline no longer makes the story shared', () => {
    const content = copy({ title: 'Plan presented', dateline: 'CAPE TOWN', text: 'Gauteng officials presented the plan.' });
    expect(classifyGeoFocus(row(content, ['gauteng', 'western_cape']), ['gauteng'])).toBe('primary');
  });

  it('a non-gazetteer dateline changes nothing', () => {
    const content = copy({ title: 'Race day', dateline: 'BARBERTON', text: 'Runners gathered in Mpumalanga for the marathon.' });
    expect(findLeadingDateline(content)?.place).toBe('BARBERTON');
    expect(classifyGeoFocus(row(content, ['mpumalanga']), ['mpumalanga'])).toBe('primary');
  });

  it('an incidental article stays incidental, and an untagged one stays none', () => {
    const content = copy({ title: 'Harbour story', dateline: 'DURBAN', text: 'A story about the harbour.' });
    expect(classifyGeoFocus(row(content, ['gauteng', 'kwazulu_natal']), ['gauteng'])).toBe('incidental');
    expect(classifyGeoFocus(row(content, ['kwazulu_natal']), ['gauteng'])).toBe('none');
  });
});

describe('ambiguous and unsupported formats are left exactly as before', () => {
  it.each([
    ['no byline: a place at the start of the text', 'JOHANNESBURG - Police said the suspect was arrested.'],
    ['no byline: mid-text', 'The court heard evidence. PRETORIA - Police said more arrests would follow.'],
    ['a four-word upper-case run', `${BYLINE} THE CITY OF JOHANNESBURG - Police said.`],
    ['an unspaced dash', `${BYLINE} JOHANNESBURG-Police said.`],
    ['a half-spaced dash', `${BYLINE} JOHANNESBURG -Police said.`],
    ['a double dash', `${BYLINE} JOHANNESBURG -- Police said.`],
    ['a comma and date', `${BYLINE} JOHANNESBURG, 12 May - Police said.`],
    ['a colon', `${BYLINE} JOHANNESBURG: Police said.`],
    ['an agency in parentheses', `${BYLINE} JOHANNESBURG (Agency) - Police said.`],
    ['mixed case', `${BYLINE} Johannesburg - Police said.`],
    ['a dash followed by a lower-case word', `${BYLINE} JOHANNESBURG - based firms reported growth.`],
    ['a bar label', `${BYLINE} WATCH | JOHANNESBURG residents describe the flooding.`],
    ['a breaking-news label', 'BREAKING NEWS | Johannesburg mayor elected.'],
  ])('%s', (_name, content) => {
    expect(classifyGeoFocus(row(content, ['gauteng', 'kwazulu_natal']), ['gauteng'])).toBe('primary');
  });

  it('only the first dateline after a byline is blanked; a second one keeps counting', () => {
    const content = `${BYLINE} DURBAN - Police said. JOHANNESBURG - Officials said.`;
    const tags = ['gauteng', 'kwazulu_natal'];
    expect(findLeadingDateline(content)?.place).toBe('DURBAN');
    // Before the correction both read as shared. Now the first no longer counts and the second still does.
    expect(classifyGeoFocus(row(content, tags), ['kwazulu_natal'])).toBe('incidental');
    expect(classifyGeoFocus(row(content, tags), ['gauteng'])).toBe('primary');
  });

  it('a dateline cut by the 400-character window before its separator is not recognised', () => {
    const body = `${'p'.repeat(400 - BYLINE.length - ' JOHANNESBURG'.length)}${BYLINE} JOHANNESBURG - Police said.`;
    expect(classifyGeoFocus(row(body, ['gauteng']), ['gauteng'])).toBe('primary');
  });
});

describe('the 400-character window is preserved', () => {
  const lead = `${BYLINE} JOHANNESBURG - W`;
  const fill = (n: number) => 'a'.repeat(n);

  it('blanking keeps every character position and never widens the text', () => {
    const text = `${lead}${fill(50)} and more`;
    const blanked = blankLeadingDateline(text);
    const { start, end } = findLeadingDateline(text)!;
    expect(blanked).toHaveLength(text.length);
    expect([blanked.slice(0, start), blanked.slice(end)]).toEqual([text.slice(0, start), text.slice(end)]);
    expect(blanked.slice(start, end)).toBe(' '.repeat('JOHANNESBURG'.length));
    expect(text.slice(start, end)).toBe('JOHANNESBURG');
  });

  it('a genuine mention just inside the window survives; one that straddles or follows it does not enter', () => {
    const toEdge = 400 - lead.length;
    expect(classifyGeoFocus(row(`${lead}${fill(toEdge - 12)} Pretoria said`, ['gauteng']), ['gauteng'])).toBe('primary');
    expect(classifyGeoFocus(row(`${lead}${fill(toEdge - 4)} Pretoria said`, ['gauteng']), ['gauteng'])).toBe('incidental');
    expect(classifyGeoFocus(row(`${lead}${fill(toEdge)} Pretoria said`, ['gauteng']), ['gauteng'])).toBe('incidental');
  });

  it('KNOWN LIMITATION: when the only in-window place is the dateline and the text confirms that place just past the window, local reporting is no longer recognised (seen once in new data)', () => {
    // The correction does not read past the window to rescue the dateline; the
    // window rule is unchanged. The story is still retrieved and can still be
    // delivered, but without local standing. Asserted so any change is deliberate.
    const toEdge = 400 - lead.length;
    const content = `${lead}${fill(toEdge - 5)} More pupils gathered at a Pretoria arena.`;
    expect(classifyGeoFocus(row(content, ['gauteng']), ['gauteng'])).toBe('incidental');
  });

  it('never alters the stored row', () => {
    const r = row(copy({ title: 'T', dateline: 'JOHANNESBURG', text: 'Text.' }), ['gauteng']);
    const before = JSON.stringify(r);
    classifyGeoFocus(r, ['gauteng']);
    expect(JSON.stringify(r)).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// Shared callers, through real context and request assembly.
// ---------------------------------------------------------------------------

const PARTY = 'ent-party';
const QUESTION = 'What municipal service issues are being reported in Gauteng today?';
const NATIONAL_QUESTION = 'What municipal service issues are being reported today?';

function article(o: { id: string; title: string; content: string; tags: string[]; hours?: number; sentiment?: number }): SynthArticle {
  return {
    id: o.id, ev: o.id as Ev, title: o.title, content: o.content, summary: null,
    source_name: 'Wire', platform: 'rss',
    published_at: ago(o.hours ?? 3), created_at: ago(o.hours ?? 3),
    url: `https://pub.example/${o.id}`,
    issue_categories: [], dominant_themes: [],
    entity_mentions: [{ entity_id: PARTY, entity_name: 'Example Party', sentiment_score: o.sentiment ?? -0.5 }],
    province_tags: o.tags,
  } as SynthArticle;
}

/** Filed from Johannesburg, about an Eastern Cape municipality: the failing shape. */
const datelineOnly = article({
  id: 'dateline-only', tags: ['gauteng', 'eastern_cape'],
  title: 'Minister confronted over municipal water service outage',
  content: copy({
    title: 'Minister confronted over municipal water service outage', dateline: 'JOHANNESBURG',
    text: 'Residents of a coastal municipality in the Eastern Cape confronted the minister over municipal water service failures. ',
  }) + 'Residents said the municipal service had failed for weeks. '.repeat(10),
});

/** The same dateline, but the text reports from the queried province. */
const datelinePlusLocal = article({
  id: 'dateline-plus-local', tags: ['gauteng'],
  title: 'Council approves emergency municipal water service repairs',
  content: copy({
    title: 'Council approves emergency municipal water service repairs', dateline: 'JOHANNESBURG',
    text: 'The City of Johannesburg council approved emergency municipal water service repairs. ',
  }) + 'The municipal service repairs will run for a month. '.repeat(10),
});

/** Captioned dateline, story elsewhere (observed shape). */
const captionedDatelineOnly = article({
  id: 'captioned-dateline-only', tags: ['gauteng', 'north_west'], hours: 4,
  title: 'Escapee re-arrested after municipal service protest',
  content: copy({
    title: 'Escapee re-arrested after municipal service protest', caption: 'A person named twice in the photo caption above',
    dateline: 'PRETORIA', text: 'An escapee was re-arrested in a mining town in the North West after a municipal service protest. ',
  }) + 'Police said the municipal service protest had been peaceful. '.repeat(8),
});

function corpus(sampleIds: string[], articles: SynthArticle[] = [datelineOnly, datelinePlusLocal, captionedDatelineOnly]) {
  return {
    articles,
    entities: [{ id: PARTY, name: 'Example Party' }],
    watchlist: [{ entity_id: PARTY, name: 'Example Party' }],
    narratives: [{
      entity_id: PARTY, detected_at: ago(2), shift_type: 'spike_negative', magnitude: 3,
      narrative_tag: 'negative volume spike (3 vs 0 articles)', source_count: 2,
      sample_article_ids: sampleIds, is_active: true,
    }],
  };
}

async function assemble(sampleIds: string[], question = QUESTION) {
  const { client } = makeSupabase(corpus(sampleIds));
  const context = await buildAgentContext('client-1', question, client as never);
  return { context, prompt: buildSystemPrompt(context, [], 'query', 1_000) };
}

describe('article evidence selection', () => {
  it('a dateline-only article is no longer local evidence; local reporting with the same dateline still is', async () => {
    const { context } = await assemble([]);
    const find = (id: string) => context.top_articles.find((a) => a.id === id)!;
    expect(find('dateline-only')).toMatchObject({ geo_focus: 'incidental' });
    expect(find('captioned-dateline-only')).toMatchObject({ geo_focus: 'incidental' });
    expect(find('dateline-plus-local')).toMatchObject({ geo_focus: 'primary', evidence_tier: 'local' });
    expect(find('dateline-only').evidence_tier).not.toBe('local');
    expect(find('captioned-dateline-only').evidence_tier).not.toBe('local');
    // Out of the local tier, it keeps only the ordinary excerpt ceiling.
    expect((find('dateline-only').excerpt ?? '').length).toBeLessThanOrEqual(ARTICLE_EXCERPT_MAX_CHARS);
  });

  it('renders stored text and provenance unchanged: the dateline is blanked only inside classification', async () => {
    const { prompt } = await assemble([]);
    expect(prompt).toContain('JOHANNESBURG - The City of Johannesburg council approved');
    expect(prompt).toContain('https://pub.example/dateline-plus-local');
  });

  it('a question naming no province classifies nothing geographically, as before', async () => {
    const { context } = await assemble([], NATIONAL_QUESTION);
    for (const a of context.top_articles) expect(a.geo_focus ?? 'none').toBe('none');
  });
});

describe('narrative sample locality', () => {
  const standing = { local: 2, partial: 1, not_established: 0, not_scoped: -1 } as const;

  it.each<[string[], string]>([
    [['dateline-only'], 'not_established'],
    [['captioned-dateline-only'], 'not_established'],
    [['dateline-only', 'dateline-plus-local'], 'partial'],
    [['dateline-plus-local'], 'local'],
    [['dateline-only', 'missing-id'], 'not_established'],
    [['dateline-plus-local', 'missing-id'], 'partial'],
  ])('sample %j → %s', async (sample, expected) => {
    const { context } = await assemble(sample);
    expect(context.recent_narratives![0].local_applicability).toBe(expected);
  });

  it('a dateline-only sample is NOT ESTABLISHED, never "confirmed elsewhere", in the assembled request', async () => {
    const { prompt } = await assemble(['dateline-only']);
    expect(prompt).toContain('[LOCAL APPLICABILITY NOT ESTABLISHED]');
    expect(prompt).toMatch(/which is not the same as knowing none does/);
    expect(prompt).not.toMatch(/MIXES LOCAL AND NON-LOCAL/);
  });

  it('the correction never makes a verdict stronger than the same sample with genuine local evidence', async () => {
    const genuineTwin = { ...datelineOnly, content: `${datelineOnly.content} The Johannesburg council responded.`.replace('coastal municipality in the Eastern Cape', 'Johannesburg ward') };
    const samples = [['dateline-only'], ['dateline-only', 'dateline-plus-local'], ['dateline-only', 'missing-id']];
    for (const sample of samples) {
      const shifts = corpus(sample).narratives;
      const plain = makeSupabase(corpus(sample));
      const twin = makeSupabase(corpus(sample, [genuineTwin as SynthArticle, datelinePlusLocal, captionedDatelineOnly]));
      const withDateline = (await classifyNarrativeLocality(plain.client as never, shifts as never, ['gauteng'])).get(narrativeKey(shifts[0]))!;
      const withGenuine = (await classifyNarrativeLocality(twin.client as never, shifts as never, ['gauteng'])).get(narrativeKey(shifts[0]))!;
      expect(standing[withDateline], `${sample}: ${withDateline} vs ${withGenuine}`).toBeLessThanOrEqual(standing[withGenuine]);
    }
  });
});

describe('proxy-signal applicability', () => {
  it('an article-derived signal from a dateline-only article is not established as local; from local reporting it is', async () => {
    const { context, prompt } = await assemble([]);
    const fromArticle = (context.proxy_risk_candidates ?? []).filter((c) => c.signal_type === 'negative_sentiment_entity_mention');
    const byEvidence = (id: string) => fromArticle.filter((c) => c.evidence.includes(context.top_articles.find((a) => a.id === id)!.title));
    expect(byEvidence('dateline-only').length).toBeGreaterThan(0);
    for (const c of byEvidence('dateline-only')) expect(c.local_applicability).toBe('not_established');
    for (const c of byEvidence('captioned-dateline-only')) expect(c.local_applicability).toBe('not_established');
    expect(byEvidence('dateline-plus-local').length).toBeGreaterThan(0);
    for (const c of byEvidence('dateline-plus-local')) expect(c.local_applicability).toBe('local');
    expect(prompt).toContain('PROXY RISK BACKGROUND');
  });

  it('a question naming no province leaves applicability unscoped', async () => {
    const { context } = await assemble([], NATIONAL_QUESTION);
    for (const c of context.proxy_risk_candidates ?? []) expect(c.local_applicability).toBe('not_scoped');
  });
});
