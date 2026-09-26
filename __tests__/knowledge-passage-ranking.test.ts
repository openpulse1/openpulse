import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createFakeKnowledgeClient, type KnowledgeRowFixture } from './document-retrieval-harness';
import { installNetworkTrap, makeSupabase, networkAttempts } from './agent-eval/harness';
import fixture from './fixtures/knowledge-passage-ranking.json';
import excerpts from './fixtures/knowledge-excerpt-regressions.json';

const h = vi.hoisted(() => ({
  client: null as null | { from: (table: string) => unknown; rpc: (name: string, args: Record<string, unknown>) => unknown },
  keywords: '',
}));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({
  from: (table: string) => h.client!.from(table),
  rpc: (name: string, args: Record<string, unknown>) => h.client!.rpc(name, args),
}) }));
vi.mock('@/lib/knowledge/embed', () => ({ embedText: async () => [0.1] }));
vi.mock('@/lib/ai/deepseek', () => ({ callDeepSeek: async () => ({ text: h.keywords }) }));

import { searchKnowledgeBaseHybrid, selectKnowledgeResultExcerpt, hasKnowledgeQueryMatch, type SearchResult } from '@/lib/knowledge/search';
import { buildAgentContext } from '@/lib/ai/agent-context';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';

type Row = (typeof fixture.rows)[number];
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const found = (index: number) => fixture.rows.find((r) => r.chunk_index === index)!;
const evidence = fixture.evidence[0].literal;
function result(row: Row): SearchResult {
  return { id: row.id, content: row.content, source: row.source_title, source_type: row.document_type,
    chunk_index: row.chunk_index, similarity: 0.03, retrieval_method: 'vector' };
}
function synthetic(id: string, content: string, source = 'Review Report'): Row {
  return { ...found(43), id, content, content_sha256: hash(content), source_title: source, title: source };
}
function load(rows: Row[], rpc: Row[] = [], fail = false) {
  const db = createFakeKnowledgeClient(rows.map((r) => ({ ...r, passage_id: r.id, embedding: [0.1], classification_status: 'review' })) as KnowledgeRowFixture[]);
  h.client = {
    from: db.client.from,
    rpc: async (name, args) => {
      if (name === 'match_pmg_content') return { data: [], error: null };
      if (fail) return { data: null, error: { message: 'offline RPC failure' } };
      const types = args.filter_document_types as string[] | undefined;
      return { data: rpc.filter((r) => !types || types.includes(r.document_type)).map((r, i) => ({
        // The real RPC returns source_title but not title. Rank/score are
        // controlled inputs: the failed live run recorded neither.
        id: r.id, content: r.content, source_title: r.source_title, document_type: r.document_type,
        chunk_index: r.chunk_index, vector_rank: i + 1, rrf_score: 0.03, matched_by: 'vector',
      })), error: null };
    },
  };
  return db;
}

beforeEach(() => {
  installNetworkTrap();
  h.keywords = fixture.keywords;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  expect(networkAttempts()).toEqual([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('document passage ranking with competing RPC and lexical evidence', () => {
  it.each(['observed', 'reversed', 'empty', 'failed'] as const)('delivers frozen E3 evidence with %s RPC inputs', async (mode) => {
    for (const row of fixture.rows) expect(hash(row.content)).toBe(row.content_sha256);
    const rpc = fixture.live_returned_indexes.map(found);
    let supplied = rpc;
    if (mode === 'empty') supplied = [];
    if (mode === 'reversed') supplied = [...rpc].reverse();
    load(fixture.rows, supplied, mode === 'failed');
    const res = await searchKnowledgeBaseHybrid(fixture.question, 6, fixture.keywords);
    expect(res.results.filter((r) => [43, 177].includes(r.chunk_index ?? -1) && r.content.includes(evidence))).toHaveLength(2);
  });

  it('delivers an exact lexical passage alongside a full RPC of weaker passages', async () => {
    const target = synthetic('target', 'The report states that the dam repair cost is R12 million.');
    const rpc = Array.from({ length: 6 }, (_, i) => synthetic(`rpc-${i}`, 'The report lists dam maintenance dates.'));
    load([target, ...rpc], rpc);
    const res = await searchKnowledgeBaseHybrid('What is the dam repair cost in the report?', 6, 'dam repair cost');
    expect(res.results.map((r) => r.id)).toContain('target');
  });

  it('keeps a relevant RPC passage above title-only matches', async () => {
    const target = synthetic('target', 'The report states that the dam repair cost is R12 million.');
    const others = Array.from({ length: 20 }, (_, i) => synthetic(`title-${i}`, 'Contents and publication details.'));
    load([target, ...others], [target]);
    const res = await searchKnowledgeBaseHybrid('What is the dam repair cost in the report?', 6, 'dam repair cost');
    expect(res.results.map((r) => r.id)).toContain('target');
  });

  it.each(['Ndlovu', 'Jacobs'])('delivers a recommendation about %s alongside competing RPC evidence', async (person) => {
    const target = synthetic('target', `It is recommended that the prosecuting authority consider the case against Ms ${person}.`);
    const wrongPerson = synthetic('wrong-person', 'It is recommended that the prosecuting authority consider the case against Ms Botha.');
    const scattered = synthetic('scattered', `The commission heard from ${person}. ${'Administrative chronology. '.repeat(80)} The report recommended changes. ${'Administrative chronology. '.repeat(80)} The prosecuting authority acknowledged receipt.`);
    load([target, wrongPerson, scattered], [wrongPerson, scattered]);
    const res = await searchKnowledgeBaseHybrid(`What did the report recommend about prosecuting ${person}?`, 2, `${person} prosecution recommendation`);
    expect(res.results.map((r) => r.id)).toContain('target');
  });

  it('matches the requested subject when it has no recommendation wording', async () => {
    const target = synthetic('target', 'Witness Jacobs described turbine failures and a repair backlog.');
    const other = synthetic('other', 'It is recommended that the prosecuting authority consider the case against Ms Jacobs.');
    load([target, other], [other]);
    const res = await searchKnowledgeBaseHybrid('What did Jacobs describe about turbine failures in the report?', 2, 'Jacobs turbine failures');
    expect(res.results.map((r) => r.id)).toContain('target');
  });

  it('preserves the top semantic paraphrase despite repeated lexical distractors', async () => {
    const source = 'Western Cape Drought Response Report (2024)';
    const target = synthetic('semantic', 'Provincial authorities estimated that restoring municipal water supply after the dry spell would require R2.3 billion over three years.', source);
    const noise = Array.from({ length: 8 }, (_, i) => synthetic(`noise-${i}`,
      'The committee noted the cost of the drought response report and asked when the drought cost figures would be tabled.', source));
    load([target, ...noise], [target]);
    const res = await searchKnowledgeBaseHybrid('What does the drought response report say the drought cost?', 6, 'drought response report cost');
    expect(res.results[0].id).toBe('semantic');
  });

  it('gives both disjoint retrieval legs three of six slots without score-scale assumptions', async () => {
    const semantic = Array.from({ length: 6 }, (_, i) => synthetic(`semantic-${i}`, 'Restoring municipal water supply would require investment.'));
    const lexical = Array.from({ length: 6 }, (_, i) => synthetic(`lexical-${i}`, 'Drought repair cost report. '.repeat(30)));
    load([...semantic, ...lexical], semantic);
    const res = await searchKnowledgeBaseHybrid('What does the report say about drought repair cost?', 6, 'drought repair cost');
    expect(res.results.map((r) => r.id)).toEqual(['semantic-0', 'lexical-0', 'semantic-1', 'lexical-1', 'semantic-2', 'lexical-2']);
  });

  it('does not spend a duplicate slot when the retrieval legs agree', async () => {
    const shared = synthetic('shared', 'The report states that the dam repair cost is R12 million.');
    const others = Array.from({ length: 8 }, (_, i) => synthetic(`other-${i}`, 'Dam repair cost report.'));
    load([shared, ...others], [shared, ...others.slice(0, 3)]);
    const res = await searchKnowledgeBaseHybrid('What is the dam repair cost in the report?', 6, 'dam repair cost');
    expect(res.results).toHaveLength(6);
    expect(new Set(res.results.map((r) => r.id)).size).toBe(6);
    expect(res.results[0].id).toBe('shared');
  });

  it('uses lexical ordering alone when no semantic candidates are available', async () => {
    const target = synthetic('target', 'The dam repair cost is R12 million.');
    const noise = synthetic('noise', 'The dam inspection is scheduled.');
    load([target, noise]);
    const res = await searchKnowledgeBaseHybrid('What is the dam repair cost in the report?', 1, 'dam repair cost');
    expect(res.results[0].id).toBe('target');
  });

  it('does not change RPC precedence for non-document queries', async () => {
    const lexical = synthetic('lexical', 'Water repairs were completed in the district.');
    const vector = synthetic('vector', 'Repairs to municipal supplies resumed.');
    load([lexical, vector], [vector]);
    const res = await searchKnowledgeBaseHybrid('Water repairs', 2, 'water repairs');
    expect(res.results[0].id).toBe('vector');
  });

  it('preserves class restrictions and deduplicates a row found by both paths', async () => {
    const rpc = fixture.live_returned_indexes.map(found);
    const resRows = [...fixture.rows, { ...found(43), id: 'excluded', document_type: 'manifesto' }];
    const db = load(resRows, [found(43), ...rpc]);
    const res = await searchKnowledgeBaseHybrid(fixture.question, 6, fixture.keywords, { documentTypes: ['report'] });
    expect(res.results.every((r) => r.source_type === 'report')).toBe(true);
    expect(res.results.filter((r) => r.id === found(43).id)).toHaveLength(1);
    expect(res.filterViolationsDropped).toBe(0);
    for (const q of db.log.filter((q) => q.kind === 'select')) {
      expect(q.filters).toContainEqual({ op: 'in', column: 'document_type', values: ['report'] });
    }
  });
});

describe('the answering passage survives context and final request assembly', () => {
  it.each([43, 177])('preserves paragraph and qualification from chunk %i in the real context path', async (index) => {
    load([found(index)], [found(index)]);
    const services = makeSupabase({ articles: [], clientId: 'test-client' });
    const context = await buildAgentContext('test-client', fixture.question, services.client as unknown as SupabaseClient);
    const delivered = context.knowledge_chunks![0];
    expect(delivered.chunk_text).toBe(found(index).content.trim());
    expect(delivered.chunk_text).toContain(evidence);
    expect(delivered.chunk_text).toContain(index === 43 ? '2081. It is recommended' : '2532. It is recommended');
    expect(delivered.chunk_text).toContain('should consider');
    // Existing display-name normalization removes the trailing parenthesis.
    expect(delivered.document_name).toBe('Zondo Commission (State Capture) Report Part IV Vol 4: The Capture of Eskom');
    const request = buildSystemPrompt(context, [], 'query');
    expect(request).toContain(delivered.chunk_text);
    expect(request).toContain(evidence);
    expect(request).toContain(delivered.document_name);
  });

  it('selects identical passage bytes independently of the document title', () => {
    const original = result(found(43));
    expect(selectKnowledgeResultExcerpt(original, fixture.question, 1000)).toBe(
      selectKnowledgeResultExcerpt({ ...original, source: 'Unrelated Report' }, fixture.question, 1000));
  });

  it('keeps a negation and qualification together in a verbatim passage', () => {
    const statement = 'The panel did not recommend prosecuting Jacobs. This was a procedural decision, not an acquittal.';
    const row = synthetic('qualified', `${'Background chronology. '.repeat(80)}${statement}${' Subsequent events. '.repeat(40)}`);
    const excerpt = selectKnowledgeResultExcerpt(result(row), 'What did the report recommend about prosecuting Jacobs?', 850);
    expect(excerpt).toContain(statement);
    expect(excerpt.length).toBeLessThanOrEqual(850);
    for (const span of excerpt.replace(/ …$/, '').split('\n[…]\n').map((span) => span.replace(/^… /, ''))) expect(row.content).toContain(span);
  });

  it('retains a funding answer in the opening while selecting a later topical passage', () => {
    const c = fixture.funding_case;
    expect(hash(c.content)).toBe(c.content_sha256);
    const r = result(synthetic('funding', c.content, c.source_title));
    const excerpt = selectKnowledgeResultExcerpt(r, c.question, 1000);
    expect(excerpt).toContain(c.evidence);
    expect(excerpt).toContain('excludes loans');
    expect(excerpt.length).toBeLessThanOrEqual(1000);
  });

  it.each([['VAT', 'private'], ['land', 'landlord'], ['NHI', 'something']])('does not select %s as a substring of %s', (term, decoy) => {
    const row = synthetic('token', `${'Background chronology. '.repeat(80)}${decoy} budget taxation ${'other detail '.repeat(40)}`);
    const excerpt = selectKnowledgeResultExcerpt(result(row), `What does the report say about ${term}?`, 1000);
    expect(excerpt).toBe(row.content.slice(0, 1000));
  });

  it.each([0, 7, 850, 1000, 4000])('obeys a %i-character budget and retains original bytes', (limit) => {
    const r = result(found(177));
    const excerpt = selectKnowledgeResultExcerpt(r, fixture.question, limit);
    expect(excerpt.length).toBeLessThanOrEqual(limit);
    for (const span of excerpt.replace(/ …$/, '').split('\n[…]\n').map((span) => span.replace(/^… /, ''))) expect(r.content).toContain(span);
  });

  it('stays bounded across small budgets and does not reorder the excerpt spans', () => {
    const r = result(found(43));
    for (const limit of [0, 1, 7, 8, 9, 31, 32, 33, 99, 100, 101, 849, 850, 851, 999, 1000, 1001, 1100]) {
      const excerpt = selectKnowledgeResultExcerpt(r, fixture.question, limit);
      expect(excerpt.length).toBeLessThanOrEqual(limit);
      const spans = excerpt.replace(/ …$/, '').split('\n[…]\n').map((span) => span.replace(/^… /, ''));
      let end = 0;
      for (const span of spans) {
        const at = r.content.indexOf(span, end);
        expect(at).toBeGreaterThanOrEqual(end);
        end = at + span.length;
      }
    }
  });
});


describe('subject terms and verbatim excerpt boundaries', () => {
  it.each(excerpts.comparisons)('$title #$chunk: $question', (c) => {
    const passage = excerpts.passages[`${c.title}#${c.chunk}` as keyof typeof excerpts.passages];
    expect(hash(passage.content)).toBe(passage.sha256);
    expect(passage.content).toContain(c.literal);
    const selected = selectKnowledgeResultExcerpt(result(synthetic('comparison', passage.content, c.title)), c.question, 850);
    expect(selected.length).toBeLessThanOrEqual(850);
    expect(selected).toContain(c.literal);
  });

  it.each(excerpts.flag_queries)('function-word framing does not add relevance: %s', (query) => {
    for (const p of Object.values(excerpts.passages)) {
      expect(hash(p.content)).toBe(p.sha256);
      expect(hasKnowledgeQueryMatch(p.content, query)).toBe(hasKnowledgeQueryMatch(p.content, query.replace(/\band\b/g, '')));
    }
  });

  it.each(['and', 'for', 'with', 'will', 'their', 'compare', 'comparison', 'manifestos'])('does not count %s as a second subject', (word) => {
    expect(hasKnowledgeQueryMatch(`Water ${word} general background.`, `Water ${word} shortages`)).toBe(false);
    expect(hasKnowledgeQueryMatch('Water shortages continue.', `Water ${word} shortages`)).toBe(true);
  });

  it.each([
    ['Muslim marriage', 'Muslim marriages'], ['Muslim marriages', 'Muslim marriage'],
    ['Housing policy', 'Housing policies'], ['Housing policies', 'Housing policy'],
    ['Municipal services', 'Municipal service'], ['Municipal service', 'Municipal services'],
  ])('matches conservative inflections: %s / %s', (query, text) => {
    expect(hasKnowledgeQueryMatch(text, query)).toBe(true);
  });

  it('does not count two inflections of one subject as two subjects', () => {
    expect(hasKnowledgeQueryMatch('Housing.', 'Housing houses')).toBe(false);
    expect(hasKnowledgeQueryMatch('Service.', 'Service services')).toBe(false);
  });

  it('keeps complete opening sentences instead of dangling a negation across a gap', () => {
    const opening = 'The inquiry established the contractual history.';
    const content = opening + ' Trillian was not ' + 'responsible for this administrative step '.repeat(25)
      + '. The separate dam repair cost was R12 million. The estimate excludes tax. ' + 'Appendix notes. '.repeat(60);
    const selected = selectKnowledgeResultExcerpt(result(synthetic('negation', content)), 'How much was the dam repair cost?', 850);
    expect(selected).toContain('The separate dam repair cost was R12 million.');
    expect(selected).toContain('The estimate excludes tax.');
    expect(selected.split('\n[…]\n')[0]).toBe(opening);
    expect(selected).not.toMatch(/\b(?:not|no|never)\s*\n\[…]\n/);
    for (const span of selected.replace(/ …$/, '').split('\n[…]\n').map((v) => v.replace(/^… /, ''))) expect(content).toContain(span);
  });
});


it('retains a recommendation whose actor follows a long qualifying clause', () => {
  const title = 'Zondo Commission (State Capture) Report Part IV Vol 4: The Capture of Eskom (2022)';
  const passage = excerpts.passages[`${title}#56` as keyof typeof excerpts.passages];
  expect(hash(passage.content)).toBe(passage.sha256);
  const selected = selectKnowledgeResultExcerpt(result(synthetic('qualified-recommendation', passage.content, title)),
    'What did the Zondo Commission recommend regarding Anoj Singh and the HEA transaction at Eskom?', 1000);
  expect(selected).toContain('with a view to a possible prosecution of Mr Anoj Singh and Mr Maritz');
  expect(selected).toContain('It is recommended');
});

describe('named-manifesto evidence between the opening and excerpt limit', () => {
  it.each([
    ['Compare the ANC and DA manifestos on VAT on food.', 850],
    ['What does the ANC manifesto say about VAT on food?', 1000],
    ['Compare the ANC and DA manifestos on VAT.', 850],
  ] as const)('retains the in-prefix commitment through assembly: %s', async (question, limit) => {
    // Constructed text isolates the gap; this is not a sourced party position.
    const commitment = 'The ANC will expand the zero-rated VAT basket to include more basic food items such as bread and chicken.';
    const content = 'Our manifesto opens with VAT relief on food for households. '
      + 'We have governed through difficult years and we have learned from our mistakes as a movement of the people. '.repeat(3)
      + commitment + ' '
      + 'Our commitments on jobs, schools, clinics and safer communities are set out in the sections that follow. '.repeat(5)
      + 'Later in this chapter we return to VAT and food prices when we discuss inflation. '
      + 'Closing remarks on renewal and unity. '.repeat(6);
    const row = { ...synthetic('prefix-commitment', content, 'ANC 2024 Election Manifesto'), document_type: 'manifesto' };
    expect(content.slice(0, limit)).toContain(commitment);
    const selected = selectKnowledgeResultExcerpt(result(row), question, limit);
    expect(selected).toContain(commitment);
    expect(selected.length).toBeLessThanOrEqual(limit);

    load([row], [row]);
    h.keywords = 'VAT food';
    const services = makeSupabase({ articles: [], clientId: 'test-client' });
    const context = await buildAgentContext('test-client', question, services.client as unknown as SupabaseClient);
    const delivered = context.knowledge_chunks!.find((chunk) => chunk.document_name === row.source_title)!;
    expect(delivered.chunk_text).toContain(commitment);
    const request = buildSystemPrompt(context, [], 'query');
    expect(request).toContain(delivered.chunk_text.trim());
    expect(request).toContain(row.source_title);
  });

  it.each([
    ['EFF 2024 Election Manifesto', 14, 'Compare the EFF and DA manifestos on expropriation without compensation.', 850,
      'The EFF government will reintroduce the motion to amend the constitution to permit expropriation of land without compensation.'],
    ['GOOD 2024 Election Manifesto', 3, 'Compare the GOOD and DA manifestos on economic growth.', 850,
      'Economic growth means more economic activity and money circulating in the economy, and therefore more job opportunities.'],
    ['GOOD 2024 Election Manifesto', 3, 'What does the GOOD manifesto say about economic growth?', 1000,
      'Economic growth means more economic activity and money circulating in the economy, and therefore more job opportunities.'],
  ] as const)('retains the original topic-bearing sentence: %s #%i (%s)', (title, index, question, limit, literal) => {
    const passage = excerpts.passages[`${title}#${index}` as keyof typeof excerpts.passages];
    expect(hash(passage.content)).toBe(passage.sha256);
    expect(passage.content.slice(0, limit)).toContain(literal);
    const selected = selectKnowledgeResultExcerpt(result(synthetic('prefix-topic', passage.content, title)), question, limit);
    expect(selected).toContain(literal);
    expect(selected.length).toBeLessThanOrEqual(limit);
  });
});
