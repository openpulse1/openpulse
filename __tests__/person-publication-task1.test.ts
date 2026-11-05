import { createClient } from '@supabase/supabase-js';
import { beforeAll, describe, expect, it } from 'vitest';
import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';
import { personIdentityKey, verifyPersonIdentityArchive } from '@/lib/entities/person-identity';
import { preparePersonPublication, submitPersonPublication } from '@/lib/entities/person-publication';
import { personCollectionNames } from '@/lib/entities/connectors/people';
import { createEntityEvidenceRepository } from '@/lib/entities/repository';
import { createPublishedCorpusConnector } from '@/lib/entities/published-corpus-connections';
import { projectIdentitySource } from '@/lib/entities/identity-source';
import { loadVerifiedEntityEvidence } from '@/lib/entities/evidence';
import { sha256 } from '@/lib/entities/discovery';
import { syntheticPersonRows, syntheticPersonAlias, syntheticPersonBatch } from './fixtures/person-identities/batch-cases';

function prepareSyntheticReadCases() {
  const now = Date.now(), census = [...syntheticPersonRows('A'), ...syntheticPersonRows('B')];
  const a = syntheticPersonBatch('A', census, now), b = syntheticPersonBatch('B', census, now - 30000);
  const requests = [preparePersonPublication(a.collection, now), preparePersonPublication(b.collection, now)];
  return { census, b, requests };
}
let syntheticCases: ReturnType<typeof prepareSyntheticReadCases>;
beforeAll(() => { syntheticCases = prepareSyntheticReadCases(); }, 30000);

/** Read-adapter controls, not a substitute for the separately gated persisted publication regression. */
function syntheticReadAdapter() {
  const { census, b, requests } = syntheticCases;
  const collections = new Map(requests.map(request => [request.versionId, request.collection]));
  const owners = census.map(row => ({ id: row.id, name: row.name, type: row.type,
    authority_keys: [personIdentityKey(row.id)] }));
  const references = requests.flatMap(request => request.nameSurfaces.map(surface => ({
    identity_key: surface.identityKey, record_id: surface.recordId, normalized_name: surface.normalizedName, version_id: request.versionId,
  })));
  const rows = requests.flatMap((request, index) => request.names.map(reference => ({
    identity_key: reference.identityKey, record_id: reference.recordId, normalized_name: reference.normalizedName,
    version_id: request.versionId, publication_hash: request.publicationHash, publication_revision: String(index + 1),
    accepted_at: new Date().toISOString(),
    owner: owners.find(owner => owner.id === reference.recordId)!,
  }))).sort((left, right) => left.identity_key.localeCompare(right.identity_key));
  const calls: string[] = [];
  let finalRevision = '2', pageCalls = 0;
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), name = url.pathname.split('/').at(-1)!;
    calls.push(name);
    const args = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    let data: unknown;
    if (name === 'person_publication_readiness' || name === 'person_publication_readiness_status') {
      data = { state: 'ready', revision: '2', reason: null, acceptedCount: 100 };
    } else if (name === 'find_nonperson_entity_register_names') {
      data = [];
    } else if (name === 'find_entity_register_names' || name === 'find_person_entity_register_names_result') {
      const names = args.p_names as string[];
      data = references.filter(reference => names.includes(reference.normalized_name)
        || reference.identity_key === args.p_identity && rows.some(row => row.identity_key === reference.identity_key && row.normalized_name === reference.normalized_name));
      if (name === 'find_person_entity_register_names_result') data = { rows: data,
        readiness: { state: 'ready', revision: '2', reason: null, acceptedCount: 100 }, diagnostic: null };
    } else if (name === 'find_entity_canonical_identities') {
      const query = normalizeEntityName(String(args.p_name));
      data = owners.filter(owner => owner.authority_keys.includes(String(args.p_identity_key))
        || references.some(reference => reference.record_id === owner.id && reference.normalized_name === query));
    } else if (name === 'entity_register_versions') {
      const version = url.searchParams.get('id')!.slice(3);
      const collection = collections.get(version);
      data = { register_id: collection?.snapshot.registerId, collection };
    } else if (name === 'entity_register_heads') {
      data = url.searchParams.get('register_id') === 'eq.za-verified-people' ? { version_id: b.collection.receipt.snapshotSha256, revoked: false } : null;
    } else if (name === 'list_readable_person_identities') {
      pageCalls++;
      const revision = pageCalls > 1 ? finalRevision : '2';
      data = { version: 'person-publication-page-v1', revision, readiness: { state: 'ready', revision, reason: null, acceptedCount: 100 },
        nextCursor: null, rows: args.p_identity_key ? rows.filter(row => row.identity_key === args.p_identity_key)
          : args.p_limit === 1 ? rows.slice(0, 1) : rows };
    } else if (name === 'load_entity_query_context_v2') {
      const names = args.p_names as string[], matched = references.filter(reference => names.includes(reference.normalized_name));
      const keys = new Set(matched.map(reference => reference.identity_key));
      const contextNames = new Set(references.filter(reference => keys.has(reference.identity_key)).map(reference => reference.normalized_name));
      const selected = references.filter(reference => keys.has(reference.identity_key) || contextNames.has(reference.normalized_name));
      const selectedKeys = new Set(selected.map(reference => reference.identity_key));
      data = { version: 'entity-query-context-v1', observedAt: new Date().toISOString(), references: selected,
        heads: [{ register_id: 'za-verified-people', version_id: b.collection.receipt.snapshotSha256, revoked: false, publication_revision: '2' }],
        archives: [...collections].filter(([version]) => selected.some(reference => reference.version_id === version)
          && !(args.p_archive_versions as string[]).includes(version)).map(([id, collection]) => ({ id, collection })),
        canonicals: [...selectedKeys].map(identityKey => ({ identityKey, rows: owners.filter(owner => owner.authority_keys.includes(identityKey)) })),
        bindings: [], evidence: [], sources: [] };
    } else if (name === 'stage_entity_discovery_observations') {
      data = { inserted: (args.p_rows as unknown[]).length, unchanged: 0 };
    } else throw new Error('UNEXPECTED_SYNTHETIC_READ:' + name);
    return Response.json(data);
  };
  const db = createClient('https://local-fixture.invalid', 'synthetic-only', { global: { fetch: transport }, auth: { persistSession: false } });
  return { db, requests, census, rows, calls, setFinalRevision: (revision: string) => { finalRevision = revision; } };
}

describe('Task 1 offline controls - synthetic mechanics only', () => {
  it('prepares 50 plus 50 source-bound controls with existing UUIDs and reviewed aliases', () => {
    const fixture = syntheticReadAdapter();
    for (const request of fixture.requests) {
      expect(request.corrections).toHaveLength(50);
      expect(request.nameSurfaces).toHaveLength(100);
      expect(request.corrections.every(row => row.entityId === row.expected?.id && row.expectedRevision === null)).toBe(true);
      expect(request.collection.snapshot.records.every(row => row.role === null)).toBe(true);
    }
    expect(fixture.requests[0].nameSurfaces.find(row => row.value === 'Alexandra Ndlovu')?.kind).toBe('alias');
    expect(fixture.requests[1].nameSurfaces.find(row => row.value === 'Alexandra Ndlovu')?.kind).toBe('canonical');
  });
  it('reads every unshared canonical/alias surface from both archived versions', async () => {
    const fixture = syntheticReadAdapter(), repo = createEntityEvidenceRepository(fixture.db);
    for (const [batch, request] of fixture.requests.entries()) {
      for (const [index, correction] of request.corrections.entries()) {
        const key = correction.binding.identityKey, canonical = correction.expected!.name;
        const source = await repo.loadIdentitySource(key);
        expect(projectIdentitySource(source!, Date.now())?.existingEntityId).toBe(correction.entityId);
        if (canonical !== 'Sam Mokoena' && canonical !== 'Alexandra Ndlovu') expect(await repo.findQueryIdentities(canonical)).toEqual([key]);
        const alias = syntheticPersonAlias(batch === 0 ? 'A' : 'B', index);
        if (alias !== 'Alexandra Ndlovu') expect(await repo.findQueryIdentities(alias)).toEqual([key]);
      }
    }
  }, 30000);
  it('retains both owners while shared aliases, identical names and bare surnames stay unresolved', async () => {
    const repo = createEntityEvidenceRepository(syntheticReadAdapter().db);
    for (const name of ['Alexandra Ndlovu', 'Sam Mokoena', 'Ndlovu', 'Mokoena']) expect(await repo.findQueryIdentities(name)).toEqual([]);
    expect((await repo.loadIdentitySourcesForName('Alexandra Ndlovu', 50)).sources).toHaveLength(2);
  });
  it('keeps cross-batch ambiguity in a warm request snapshot', async () => {
    const fixture = syntheticReadAdapter();
    for (let run = 0; run < 2; run++) {
      const repo = createEntityEvidenceRepository(fixture.db);
      await repo.prefetchQuery('Alexandra Ndlovu');
      expect(await repo.findQueryIdentities('Alexandra Ndlovu')).toEqual([]);
      expect((await repo.loadIdentitySourcesForName('Alexandra Ndlovu', 50)).sources).toHaveLength(2);
    }
  });
  it('enumerates 100 UUIDs and both batches of aliases through the real connector adapter', async () => {
    const fixture = syntheticReadAdapter(), connector = await createPublishedCorpusConnector(fixture.db, Date.now() + 30000);
    expect(connector.inventory).toHaveLength(100);
    expect(new Set(connector.inventory.map(row => row.canonicalId))).toEqual(new Set(fixture.census.map(row => row.id)));
    for (const request of fixture.requests) for (const correction of request.corrections) {
      const row = connector.inventory.find(identity => identity.canonicalId === correction.entityId)!;
      expect(row.versionId).toBe(request.versionId);
      expect(row.names).toEqual(personCollectionNames(request.collection, correction.entityId));
    }
  });
  it('stages a shared surface but never sends it to the connection writer', async () => {
    const fixture = syntheticReadAdapter(), connector = await createPublishedCorpusConnector(fixture.db, Date.now() + 30000);
    const text = 'Alexandra Ndlovu discussed RiverWatch B member 1.';
    expect(await connector.connect([{ text, sourceIdentity: 'articles', sourceRecordId: '61000000-0000-4000-8000-000000000001',
      sourceUrl: 'https://fixture.invalid/task1', sourceSha256: sha256(text), sourceClass: 'news',
      publishedAt: '2020-01-01T00:00:00Z', pageStart: null, pageEnd: null }])).toMatchObject({ inserted: 0, deferred: 1 });
    expect(fixture.calls).not.toContain('store_evidence_connections');
  });
  it('withholds a shared canonical/alias passage even when only one context anchor fits', async () => {
    const fixture = syntheticReadAdapter(), repo = createEntityEvidenceRepository(fixture.db);
    const key = fixture.requests[1].corrections[0].binding.identityKey;
    const bundle = await loadVerifiedEntityEvidence({ ...repo, loadPassageMentions: async () => { throw new Error('SHARED_SURFACE_MUST_STOP_BEFORE_PASSAGE_READ'); } }, key, Date.now());
    expect(bundle?.passages).toEqual([]);
  });
  it('rejects a revision change during enumeration instead of returning a mixed population', async () => {
    const fixture = syntheticReadAdapter(); fixture.setFinalRevision('3');
    await expect(createEntityEvidenceRepository(fixture.db).loadPublishedPersonSources(() => {})).rejects.toThrow('PERSON_PUBLICATION_CHANGED');
  });
  it('transports BIGINT revisions as strings and replays frozen requests without refreshing source clocks', async () => {
    const request = syntheticReadAdapter().requests[0], original = JSON.stringify(request), calls: unknown[] = [];
    const db = { rpc: async (_name: 'publish_person_identities', args: { p_request: typeof request }) => {
      calls.push(args.p_request);
      return { data: { publicationHash: request.publicationHash, publicationRevision: '9007199254740993', replayed: true }, error: null };
    } };
    expect((await submitPersonPublication(db, request)).publicationRevision).toBe('9007199254740993');
    expect((await submitPersonPublication(db, request)).replayed).toBe(true);
    expect(JSON.stringify(request)).toBe(original); expect(calls).toEqual([request, request]);
    expect(() => verifyPersonIdentityArchive(JSON.parse(request.collection.raw), Date.now() + 8 * 86400000)).toThrow('PERSON_SOURCE_STALE_OR_FUTURE');
  });
  it.each([null, 1, '0', '9223372036854775808'])('rejects an unranked or invalid publication revision %s', async revision => {
    const request = syntheticReadAdapter().requests[0];
    await expect(submitPersonPublication({ rpc: async () => ({ data: { publicationHash: request.publicationHash,
      publicationRevision: revision, replayed: false }, error: null }) }, request)).rejects.toThrow();
  });
});
