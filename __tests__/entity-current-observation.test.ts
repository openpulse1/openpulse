import { describe, expect, it } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { sha256, authorityKey } from '@/lib/entities/discovery';
import { observeCorpusSource, corpusSourceFor } from '@/lib/entities/corpus-discovery';
import { observationMatchesCurrentSource } from '@/lib/entities/current-observation';
import { createEntityEvidenceRepository } from '@/lib/entities/repository';
import { parseParliamentMembers } from '@/lib/entities/connectors/parliament';

const row = { id: '00000000-0000-0000-0000-000000000001', content: '😀 Zoë Dlamini spoke.',
  source_url: 'https://example.org/source', page_start: 2, page_end: 3, published_at: '2026-10-12T00:00:00Z' };
const source = corpusSourceFor('knowledge_chunks', row)!;
const observation = [...observeCorpusSource(source)][0];

describe('current entity source binding', () => {
  it('accepts unchanged source text, exact span and equivalent timestamp notation', () => {
    expect(observationMatchesCurrentSource(observation, { ...source, publishedAt: '2026-10-12T02:00:00+02:00' })).toBe(true);
  });
  it.each([
    { sourceSha256: sha256('corrected content') }, { text: 'different text' },
    { sourceUrl: 'https://example.org/different' }, { pageStart: 1 }, { pageEnd: 4 },
    { publishedAt: '2026-10-11T00:00:00Z' }, { sourceRecordId: '00000000-0000-0000-0000-000000000002' },
    { sourceClass: 'party_statement' as const }, { sourceIdentity: 'articles' },
  ])('withholds changed source metadata or content: %j', change => {
    expect(observationMatchesCurrentSource(observation, { ...source, ...change })).toBe(false);
  });
  it('withholds deleted records and altered context offsets', () => {
    expect(observationMatchesCurrentSource(observation, null)).toBe(false);
    expect(observationMatchesCurrentSource({ ...observation, sourceRecordId: `${row.id}:1` }, source)).toBe(false);
  });
  it('reconciles context offsets after non-BMP characters', () => {
    const text = '😀'.repeat(1799) + ' Zoë Dlamini spoke.';
    const original = { ...source, text, sourceSha256: sha256(text) };
    const observations = [...observeCorpusSource(original)];
    expect(observations).toHaveLength(1);
    expect(observationMatchesCurrentSource(observations[0], original)).toBe(true);
  });
  it('repository checks the current source before returning stored passage evidence', async () => {
    const collection = parseParliamentMembers('<h1>All Members</h1><group-details member-count="1" members=\'{"z":[{"id":42,"full_name":"Zoë Dlamini","party":"Example","province":"Gauteng","national":1}]}\'></group-details>', new Date().toISOString());
    const key = authorityKey(collection.snapshot.registerId, '42');
    let current = row;
    let reads = 0;
    const transport: typeof fetch = async (input) => {
      const url = new URL(String(input));
      let data: unknown;
      if (url.pathname.endsWith('/rpc/find_nonperson_entity_register_names')) data = [{ identity_key: key, record_id: '42', normalized_name: 'zoë dlamini', version_id: collection.receipt.snapshotSha256 }];
      else if (url.pathname.endsWith('/rpc/find_person_entity_register_names_result')) data = {
        rows: [], readiness: { state: 'not_requested', revision: null, reason: null }, diagnostic: null,
      };
      else if (url.pathname.endsWith('/rpc/find_entity_canonical_identities')) data = [];
      else if (url.pathname.endsWith('/entity_register_versions')) data = url.searchParams.get('select') === 'register_id'
        ? { register_id: collection.snapshot.registerId } : { collection };
      else if (url.pathname.endsWith('/entity_discovery_observations')) data = [{ payload: observation }];
      else if (url.pathname.endsWith('/knowledge_chunks')) { reads++; data = [current]; }
      else throw new Error('UNEXPECTED_REQUEST');
      return Response.json(data);
    };
    const db = createClient('https://database.test', 'fixture', { global: { fetch: transport }, auth: { persistSession: false } });
    const repository = createEntityEvidenceRepository(db);
    await repository.loadIdentitySource(key);
    expect(await repository.loadPassageMentions(key, 5)).toHaveLength(1);
    current = { ...row, content: 'The earlier identification was corrected.' };
    expect(await repository.loadPassageMentions(key, 5)).toEqual([]);
    expect(reads).toBe(2);
  });
});
