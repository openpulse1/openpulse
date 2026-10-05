import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildKnowledgeRows, createFakeKnowledgeClient, type CorpusPassage } from './document-retrieval-harness';

const h = vi.hoisted(() => ({ current: null as ReturnType<typeof createFakeKnowledgeClient> | null }));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({
  from: (t: string) => h.current!.client.from(t),
  rpc: (n: string, a: Record<string, unknown>) => h.current!.client.rpc(n, a),
}) }));
vi.mock('@/lib/knowledge/embed', async () => {
  const { suppliedVector } = await import('./document-retrieval-harness');
  return { embedText: async (q: string) => suppliedVector(q) };
});
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async () => { throw Error('unexpected call'); } }));
import { getManifestoSourceTitlesForQuery, normalizeKnowledgeSourceTitle, searchKnowledgeBaseHybrid } from '@/lib/knowledge/search';

const parties = ['ANC', 'DA', 'EFF', 'IFP', 'ACDP', 'UDM', 'FF Plus', 'ActionSA', 'BOSA'];
const title = (party: string, year: number) => year === 2024 ? `${party} 2024 Election Manifesto`
  : `${party} 2026 Local Government Elections Manifesto${party === 'EFF' ? ' (24 July 2026 edition)' : party === 'IFP' ? ' (V6)' : ''}`;
function passage(source: string, index: number, type = 'manifesto'): CorpusPassage {
  return { id: `${source}:${index}`, source_title: source, document_type: type, chunk_index: index,
    created_at: '2026-09-29T00:00:00Z', origin: 'synthetic', full_chunk_sha256: '0'.repeat(64), excerpt_offset: 0,
    content: `${source} proposes water infrastructure repairs. ` + 'Service delivery and water policy commitments benefit communities. '.repeat(25) };
}
beforeEach(() => {
  h.current = createFakeKnowledgeClient(buildKnowledgeRows(parties.flatMap(p => [2024, 2026].flatMap(y =>
    Array.from({ length: 12 }, (_, i) => passage(title(p, y), i))))));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it.each(parties)('%s: explicit cycle reaches only its own passages, across all retrieval legs', async party => {
  for (const year of [2024, 2026]) {
    const q = `What does the ${party} ${year} manifesto say about water?`;
    expect(getManifestoSourceTitlesForQuery(q)).toEqual([title(party, year)]);
    const result = await searchKnowledgeBaseHybrid(q, 10, `${party} water`);
    expect(result.results).toHaveLength(10);
    expect(new Set(result.sources)).toEqual(new Set([title(party, year)]));
  }
});
it.each(parties)('%s: comparisons and unspecified cycles retain accurately titled evidence from both cycles', async party => {
  for (const q of [`Compare ${party} 2024 and 2026 manifestos on water`, `What does the ${party} manifesto say about water?`]) {
    const result = await searchKnowledgeBaseHybrid(q, 6, `${party} water`);
    expect(result.sources.sort()).toEqual([title(party, 2024), title(party, 2026)].sort());
    expect(result.results.filter(r => r.source === title(party, 2024))).toHaveLength(3);
  }
});
it.each(parties)('%s: local and national election types select the correct cycle without a year', async party => {
  expect(getManifestoSourceTitlesForQuery(`${party} local government election manifesto water`)).toEqual([title(party, 2026)]);
  expect(getManifestoSourceTitlesForQuery(`${party} national election manifesto water`)).toEqual([title(party, 2024)]);
});
it.each([
  'EFF 2026 manifesto 31 July edition water', 'EFF 2026 manifesto 31.07 edition water',
  'EFF 2026 manifesto Setswana 08.08 edition water', 'IFP 2026 manifesto V5 water',
  'ANC 2021 manifesto water', 'ANC 2024 local government election manifesto water',
])('missing edition/cycle abstains rather than substituting: %s', async q => {
  expect(getManifestoSourceTitlesForQuery(q)).toEqual([]);
  const result = await searchKnowledgeBaseHybrid(q, 6, 'water');
  expect(result.results).toEqual([]);
});
it('preserves edition labels and accepted date/version spellings', () => {
  for (const qualifier of ['24 July 2026 edition', '24.07.2026 edition', '2026-07-24 edition']) {
    expect(getManifestoSourceTitlesForQuery(`EFF manifesto ${qualifier} water`)).toEqual([title('EFF', 2026)]);
  }
  expect(normalizeKnowledgeSourceTitle(title('EFF', 2026))).toBe(title('EFF', 2026));
  expect(getManifestoSourceTitlesForQuery('IFP V6 manifesto water')).toEqual([title('IFP', 2026)]);
});
it('keeps GOOD case safeguard and unrelated documents available', async () => {
  expect(getManifestoSourceTitlesForQuery('What is good water policy?')).toEqual([]);
  expect(getManifestoSourceTitlesForQuery('What is a good manifesto for housing?')).toEqual([]);
  expect(getManifestoSourceTitlesForQuery('What is a good 2024 manifesto for housing?')).toEqual([]);
  expect(getManifestoSourceTitlesForQuery('What does GOOD 2024 manifesto say?')).toEqual(['GOOD 2024 Election Manifesto']);
  h.current = createFakeKnowledgeClient(buildKnowledgeRows([passage('Water Infrastructure Report 2024', 0, 'report')]));
  const response = await searchKnowledgeBaseHybrid('What does the water report from 2024 say?', 6, 'water');
  expect(response.sources).toEqual(['Water Infrastructure Report 2024']);
});

it.each([
  ['Compare EFF 2026 manifesto 24 July edition with IFP 2026 manifesto V6 on water', ['EFF', 'IFP']],
  ['Compare EFF 2026 manifesto 24 July edition with ANC 2026 manifesto on water', ['EFF', 'ANC']],
])('keeps edition constraints attached to their own party: %s', async (query, selectedParties) => {
  const expected = selectedParties.map(party => title(party, 2026)).sort();
  expect(getManifestoSourceTitlesForQuery(query).sort()).toEqual(expected);
  const response = await searchKnowledgeBaseHybrid(query, 10, 'water');
  expect(response.sources.sort()).toEqual(expected);
});
it('keeps document class restrictions even with a named cycle', async () => {
  const response = await searchKnowledgeBaseHybrid('ANC 2026 manifesto water', 6, 'water', { documentTypes: ['legislation'] });
  expect(response.results).toEqual([]);
});

it('binds separately qualified parties to their requested cycles', async () => {
  const q = 'Compare the ANC 2024 manifesto with the DA 2026 manifesto on water';
  const response = await searchKnowledgeBaseHybrid(q, 10, 'ANC DA water');
  expect(response.sources.sort()).toEqual([title('ANC', 2024), title('DA', 2026)].sort());
});
it.each(['EFF 2026 manifesto 24 January edition water', 'EFF revised edition manifesto water'])('does not substitute an absent edition: %s', async q => {
  const result = await searchKnowledgeBaseHybrid(q, 6, 'water');
  expect(result.results).toEqual([]);
});
it('a sparse source cannot be padded with other cycles, parties or unreviewed editions', async () => {
  const wanted = passage(title('EFF', 2026), 0);
  const wrong = [passage(title('EFF', 2024), 0), passage(title('ANC', 2026), 0),
    passage(title('EFF', 2026) + ' revised', 0)];
  h.current = createFakeKnowledgeClient(buildKnowledgeRows([...wrong, wanted]));
  const result = await searchKnowledgeBaseHybrid('EFF 2026 manifesto water', 10, 'water');
  expect(result.results).toHaveLength(1);
  expect(result.sources).toEqual([title('EFF', 2026)]);
});

it('a broad 2026 comparison selects all nine reviewed parties with no 2024 contamination', async () => {
  const query = 'compare 2026 manifestos';
  expect(getManifestoSourceTitlesForQuery(query).sort()).toEqual(parties.map(party => title(party, 2026)).sort());
  const result = await searchKnowledgeBaseHybrid(query, 18, 'manifestos', { documentTypes: ['manifesto'] });
  expect(result.sources.sort()).toEqual(parties.map(party => title(party, 2026)).sort());
  expect(result.results).toHaveLength(18);
});
it('separately qualified cycles of one party survive a type qualifier on one clause', async () => {
  const query = 'Compare ANC 2024 manifesto with ANC 2026 local government manifesto';
  const result = await searchKnowledgeBaseHybrid(query, 6, 'ANC manifesto water');
  expect(result.sources.sort()).toEqual([title('ANC', 2024), title('ANC', 2026)].sort());
});
it('prior-answer search terms cannot reintroduce the wrong cycle after user scope selection', async () => {
  const result = await searchKnowledgeBaseHybrid('ANC 2024 national manifesto earlier answer. ANC 2026 manifesto water', 10, 'water', {
    documentTypes: ['manifesto'], manifestoIdentityQuery: 'ANC 2026 manifesto water',
  });
  expect(result.sources).toEqual([title('ANC', 2026)]);
});
