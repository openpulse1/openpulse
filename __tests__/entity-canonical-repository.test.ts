import { describe, expect, it } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { parseParliamentMembers } from '@/lib/entities/connectors/parliament';
import { authorityKey, verifiedProfileProjection } from '@/lib/entities/discovery';
import { loadVerifiedEntityEvidence } from '@/lib/entities/evidence';
import { createEntityEvidenceRepository } from '@/lib/entities/repository';

const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
function install(mode: 'bound' | 'name-only' | 'overflow' = 'bound') {
  const names = ['Zoë Dlamini', 'Zuko Dlamini'];
  const members = JSON.stringify({ members: names.map((full_name, index) => ({ id: index + 1, full_name,
    party: 'Example Party', province: 'Gauteng', national: 1 })) }).replaceAll('"', '&quot;');
  const collection = parseParliamentMembers(`<h1>All Members</h1><group-details member-count="2" members="${members}"></group-details>`, new Date().toISOString());
  const records = collection.snapshot.records;
  const keys = records.map(record => authorityKey(collection.snapshot.registerId, record.authorityId));
  let canonicalReads = 0;
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const args = init?.body ? JSON.parse(String(init.body)) : {};
    let data: unknown;
    if (url.pathname.endsWith('/rpc/find_person_entity_register_names_result') || url.pathname.endsWith('/rpc/search_person_entity_directory_result')) {
      data = { rows: [], readiness: { state: 'not_requested', revision: null, reason: null }, diagnostic: null };
    } else if (url.pathname.endsWith('/rpc/find_nonperson_entity_register_names') || url.pathname.endsWith('/rpc/search_nonperson_entity_directory')) {
      data = records.filter((record, index) => args.p_words
        ? args.p_words.every((word: string) => names[index].toLowerCase().split(' ').includes(word))
        : args.p_identity === keys[index] || args.p_names.includes(record.name.toLowerCase())).map(record => ({
        identity_key: authorityKey(collection.snapshot.registerId, record.authorityId), record_id: record.recordId,
        normalized_name: names[Number(record.recordId) - 1].toLowerCase(), version_id: collection.receipt.snapshotSha256,
      }));
    } else if (url.pathname.endsWith('/entity_register_versions')) {
      data = url.searchParams.get('select') === 'register_id' ? { register_id: collection.snapshot.registerId } : { collection };
    } else if (url.pathname.endsWith('/rpc/find_entity_canonical_identities')) {
      canonicalReads++;
      const index = keys.indexOf(args.p_identity_key);
      const canonical = { id: ids[index], name: names[index], type: 'person', authority_keys: mode === 'name-only' ? [] : [keys[index]] };
      data = mode === 'overflow' ? Array.from({ length: 51 }, () => canonical) : [canonical];
    } else throw new Error('UNEXPECTED_CANONICAL_REQUEST');
    return Response.json(data);
  };
  const db = createClient('https://database.test', 'fixture', { global: { fetch: transport }, auth: { persistSession: false } });
  return { repository: createEntityEvidenceRepository(db), keys, canonicalReads: () => canonicalReads };
}

describe('official directory bridge to canonical identities', () => {
  it('uses established authority keys and does not manufacture appointment dates', async () => {
    const fixture = install();
    const source = await fixture.repository.loadIdentitySource(fixture.keys[0]);
    expect(source?.existing).toEqual([{ id: ids[0], name: 'Zoë Dlamini', type: 'person', authorityKeys: [fixture.keys[0]] }]);
    const profile = verifiedProfileProjection(source!.snapshot, source!.policy, source!.receipt, source!.existing, source!.recordId, Date.now());
    expect(profile).toMatchObject({ existingEntityId: ids[0], role: null });
    expect(await loadVerifiedEntityEvidence(fixture.repository, fixture.keys[0], Date.now())).toMatchObject({ profile: { existingEntityId: ids[0] }, passages: [] });
    expect(fixture.canonicalReads()).toBe(1);
  });
  it('keeps two profiles from one archive attached to their respective canonical IDs', async () => {
    const fixture = install();
    const profiles = await fixture.repository.searchDirectoryProfiles('Dlamini', Date.now());
    expect(profiles.map(profile => profile.existingEntityId)).toEqual(ids);
    expect(fixture.canonicalReads()).toBe(2);
  });
  it('refuses to connect a name-only existing entity', async () => {
    const fixture = install('name-only');
    expect(await loadVerifiedEntityEvidence(fixture.repository, fixture.keys[0], Date.now())).toBeNull();
  });
  it('refuses a truncated canonical identity census', async () => {
    const fixture = install('overflow');
    await expect(fixture.repository.loadIdentitySource(fixture.keys[0])).rejects.toThrow('CANONICAL_IDENTITY_CONTEXT_INCOMPLETE');
  });
});
