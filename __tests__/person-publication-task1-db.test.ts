import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { task1Database, regeneratedTask1BaselineMetadata } from './fixtures/person-identities/task1-database';
import { jsonLiteral, literal } from './fixtures/institution-acceptance/database';
import { syntheticPersonRows, syntheticPersonBatch } from './fixtures/person-identities/batch-cases';
import type { PersonCanonical } from '@/lib/entities/person-identity';
import { personIdentityKey } from '@/lib/entities/person-identity';
import { buildPersonCollection } from '@/lib/entities/connectors/people';
import { preparePersonPublication, submitPersonPublication, type PersonPublicationRequest } from '@/lib/entities/person-publication';
import { createEntityEvidenceRepository } from '@/lib/entities/repository';
import { createPublishedCorpusConnector } from '@/lib/entities/published-corpus-connections';
import { createConnectionRepository } from '@/lib/entities/connection-repository';
import { projectIdentitySource } from '@/lib/entities/identity-source';
import { sha256, stableJson } from '@/lib/entities/discovery';
import type { ObservationSource } from '@/lib/entities/surface-observations';

const authorized = process.env.PERSON_TASK1_AUTHORIZED_SCENARIO === 'isolated-synthetic-mechanics'
  && process.env.PERSON_TASK1_PERSISTED_GATE === 'regenerated-clone-approved';
const frozenNow = Date.parse('2026-10-18T00:00:00Z');
describe.skipIf(!authorized)('Task 1 persisted 50 plus 50 regression - synthetic mechanics only', () => {
  it('preserves cumulative owners, aliases, receipts and connections without timestamp ordering or replay rollback', async () => {
    const metadata = regeneratedTask1BaselineMetadata();
    const baselineCounts = z.object({ entities: z.number().int(), people: z.number().int(), articles: z.number().int(),
      pmg: z.number().int(), documents: z.number().int(), bindings: z.number().int(), receipts: z.number().int(),
      bindingVersions: z.number().int(), observations: z.number().int(), connections: z.number().int() }).parse(metadata.counts);
    const local = task1Database(), checks: Array<{ name: string; result: string }> = [];
    const read = (query: string): unknown => JSON.parse(local.admin('begin read only;' + query + ';commit;'));
    const check = (name: string, query: string, expected: unknown) => {
      const actual = read(query), matches = stableJson(actual) === stableJson(expected);
      checks.push({ name, result: matches ? 'PASS' : 'FAIL' });
      expect(actual, name).toEqual(expected); return actual;
    };
    const syncReadClock = () => {
      const databaseNow = Number(local.admin('select ceil(extract(epoch from clock_timestamp()) * 1000)::bigint'));
      expect(databaseNow, 'disposable Postgres must run on the frozen evidence date').toBeGreaterThanOrEqual(frozenNow);
      expect(databaseNow, 'disposable Postgres must run on the frozen evidence date').toBeLessThan(frozenNow + 3_600_000);
      vi.setSystemTime(databaseNow);
    };
    const census = () => read("select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name,'type',type::text,'metadata',metadata) order by id),'[]'::jsonb) from entities") as PersonCanonical[];
    const stateQuery = "select jsonb_build_object('revision',(select publication_revision::text from entity_register_heads where register_id='za-verified-people'),'receipts',(select count(*) from entity_publication_receipts),'versions',(select count(*) from entity_publication_binding_versions),'surfaces',(select count(*) from entity_person_name_surfaces),'archives',(select count(*) from entity_register_versions),'names',(select count(*) from entity_register_names),'entities',(select count(*) from entities),'bindings',(select count(*) from entity_authority_bindings),'connections',(select count(*) from entity_evidence_connections),'observations',(select count(*) from entity_discovery_observations))";
    const baselineSourcesQuery = "select jsonb_build_object('articles',(select jsonb_agg(to_jsonb(r) order by r.id) from articles r where id::text not like 'd7100000-%'),'pmg',(select jsonb_agg(to_jsonb(r) order by r.id) from pmg_content r),'documents',(select jsonb_agg(to_jsonb(r) order by r.id) from knowledge_chunks r))";
    const verifyLookup = async (requests: PersonPublicationRequest[]) => {
      const repo = createEntityEvidenceRepository(local.db), inventory = (await createPublishedCorpusConnector(local.db, Date.now() + 60000)).inventory;
      expect(inventory).toHaveLength(metadata.nonpersonIdentities + requests.length * 50);
      const expectedOwners = new Set(requests.flatMap(request => request.corrections.map(correction => correction.entityId)));
      expect(inventory.filter(row => expectedOwners.has(row.canonicalId))).toHaveLength(requests.length * 50);
      for (const request of requests) for (const correction of request.corrections) {
        const source = await repo.loadIdentitySource(correction.binding.identityKey);
        expect(projectIdentitySource(source!, Date.now())?.existingEntityId).toBe(correction.entityId);
        const expectedNames = request.nameSurfaces.filter(surface => surface.identityKey === correction.binding.identityKey).map(surface => surface.value);
        expect(inventory.find(row => row.canonicalId === correction.entityId)?.names).toEqual(expectedNames);
        for (const name of expectedNames) {
          const shared = requests.length > 1 && ['Alexandra Ndlovu', 'Sam Mokoena'].includes(name);
          expect(await repo.findQueryIdentities(name), name).toEqual(shared ? [] : [correction.binding.identityKey]);
        }
      }
      for (const surname of ['Ndlovu', 'Mokoena']) expect(await repo.findQueryIdentities(surname)).toEqual([]);
    };
    let result = 'FAIL';
    vi.stubEnv('ENTITY_APPOINTMENTS_ENABLED', 'false');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(frozenNow);
    try {
      // Read at or after the clone's receipt timestamps while keeping the two
      // batches' synthetic evidence timestamps tied.
      syncReadClock();
      check('approved regenerated baseline counts', "select jsonb_build_object('entities',(select count(*) from entities),'people',(select count(*) from entities where type='person'),'articles',(select count(*) from articles),'pmg',(select count(*) from pmg_content),'documents',(select count(*) from knowledge_chunks),'bindings',(select count(*) from entity_authority_bindings),'receipts',(select count(*) from entity_publication_receipts),'bindingVersions',(select count(*) from entity_publication_binding_versions),'observations',(select count(*) from entity_discovery_observations),'connections',(select count(*) from entity_evidence_connections))", baselineCounts);
      const sourcesBefore = read(baselineSourcesQuery);
      const baselineInventory = (await createPublishedCorpusConnector(local.db, Date.now() + 60000)).inventory;
      expect(baselineInventory).toHaveLength(metadata.nonpersonIdentities);
      const seeds = [...syntheticPersonRows('A'), ...syntheticPersonRows('B')];
      local.admin(`begin;set role service_role;insert into entities(id,name,slug,type,metadata) select id,name,'task1-'||id::text,type::entity_type,metadata from jsonb_to_recordset(${jsonLiteral(seeds)}) x(id uuid,name text,type text,metadata jsonb);commit;`);
      const now = frozenNow, first = syntheticPersonBatch('A', census(), now);
      const requestA = preparePersonPublication(first.collection, now), receiptA = await submitPersonPublication(local.db, requestA);
      syncReadClock();
      expect(receiptA.replayed).toBe(false); await verifyLookup([requestA]);
      check('batch A binding and surface completeness', 'select jsonb_build_object(\'versions\',(select count(*) from entity_publication_binding_versions),\'surfaces\',(select count(*) from entity_person_name_surfaces))', { versions: 50, surfaces: 100 });
      const sources: ObservationSource[] = [
        ['d7100000-0000-4000-8000-000000000001', 'Taskone A Person03 leads RiverWatch A member 3.'],
        ['d7100000-0000-4000-8000-000000000002', 'Sam Mokoena leads RiverWatch A member 2.'],
      ].map(([id, text]) => ({ sourceIdentity: 'articles', sourceRecordId: id, sourceUrl: 'https://fixture.invalid/task1/' + id,
        sourceSha256: sha256(text), text, publishedAt: '2020-01-01T00:00:00Z', sourceClass: 'news', pageStart: null, pageEnd: null }));
      for (const source of sources) local.admin(`insert into articles(id,title,content,url,published_at,platform) values(${literal(source.sourceRecordId)}::uuid,'',${literal(source.text)},${literal(source.sourceUrl!)},${literal(source.publishedAt!)}::timestamptz,'rss');`);
      expect((await (await createPublishedCorpusConnector(local.db, Date.now() + 60000)).connect(sources)).inserted).toBe(2);
      const beforeB = read("select jsonb_agg(jsonb_build_object('id',id,'body',body) order by id) from entity_evidence_connections");
      const warm = createEntityEvidenceRepository(local.db);
      await warm.prefetchQuery('Taskone A Person03'); expect(await warm.findQueryIdentities('Taskone A Person03')).toHaveLength(1);
      const second = syntheticPersonBatch('B', census(), now), requestB = preparePersonPublication(second.collection, now);
      expect(second.collection.snapshot.asOf).toBe(first.collection.snapshot.asOf);
      const receiptB = await submitPersonPublication(local.db, requestB);
      syncReadClock();
      expect(BigInt(receiptB.publicationRevision)).toBeGreaterThan(BigInt(receiptA.publicationRevision));
      await verifyLookup([requestA, requestB]);
      check('batch A survives B with all IDs and aliases', "select jsonb_build_object('people',(select count(*) from current_person_binding_versions()),'aliases',(select count(*) from current_person_name_surfaces() where surface_kind='alias'))", { people: 100, aliases: 100 });
      check('timestamp ties advance numbered publication', `select to_jsonb(publication_revision::text) from entity_register_heads where register_id='za-verified-people' and observed_at=${literal(first.collection.snapshot.asOf)}::timestamptz`, receiptB.publicationRevision);
      check('existing connections retain their original bodies', "select jsonb_agg(jsonb_build_object('id',id,'body',body) order by id) from entity_evidence_connections", beforeB);
      const aIds = syntheticPersonRows('A');
      expect((await createConnectionRepository(local.db).lookupEntityEvidence(aIds[2].id)).citations).toHaveLength(1);
      expect((await createConnectionRepository(local.db).lookupEntityEvidence(aIds[1].id)).citations).toEqual([]);
      for (let run = 0; run < 2; run++) {
        const repo = createEntityEvidenceRepository(local.db); await repo.prefetchQuery('Alexandra Ndlovu');
        expect(await repo.findQueryIdentities('Alexandra Ndlovu')).toEqual([]);
        expect((await repo.loadIdentitySourcesForName('Alexandra Ndlovu', 50)).sources).toHaveLength(2);
      }
      const sharedText = 'Alexandra Ndlovu discussed RiverWatch B member 1.';
      const shared = { ...sources[0], sourceRecordId: 'd7100000-0000-4000-8000-000000000003', text: sharedText,
        sourceUrl: 'https://fixture.invalid/task1/shared', sourceSha256: sha256(sharedText) };
      local.admin(`insert into articles(id,title,content,url,published_at,platform) values(${literal(shared.sourceRecordId)}::uuid,'',${literal(sharedText)},${literal(shared.sourceUrl)},'2020-01-01','rss');`);
      expect(await (await createPublishedCorpusConnector(local.db, Date.now() + 60000)).connect([shared])).toMatchObject({ inserted: 0, deferred: 1 });
      check('ambiguous observation is unresolved and has no accepted connection', `select jsonb_build_object('observations',(select count(*) from entity_discovery_observations where payload->>'sourceRecordId' like ${literal(shared.sourceRecordId + ':%')} and payload->>'state'='unresolved' and payload->'clientVisible'='false'::jsonb),'connections',(select count(*) from entity_evidence_connections where source_record_id like ${literal(shared.sourceRecordId + ':%')}))`, { observations: 1, connections: 0 });
      const revisions = new Map(aIds.map(row => [row.id, receiptA.publicationRevision]));
      const refreshed = syntheticPersonBatch('A', census(), now - 1000);
      const competing = syntheticPersonBatch('A', census(), now - 2000);
      for (const archive of [refreshed.archive, competing.archive]) for (const person of archive.people) {
        person.review.expectedPublicationRevision = revisions.get(person.review.canonicalId)!;
        person.review.reviewedAt = new Date(Date.now() - 1000).toISOString();
      }
      const requestRefresh = preparePersonPublication(buildPersonCollection(refreshed.archive));
      const requestCompeting = preparePersonPublication(buildPersonCollection(competing.archive));
      const receiptRefresh = await submitPersonPublication(local.db, requestRefresh);
      syncReadClock();
      expect(BigInt(receiptRefresh.publicationRevision)).toBeGreaterThan(BigInt(receiptB.publicationRevision));
      check('newer revision wins despite an older valid source clock', `select jsonb_build_object('revision',publication_revision::text,'olderProof',observed_at<${literal(first.collection.snapshot.asOf)}::timestamptz) from entity_register_heads where register_id='za-verified-people'`, { revision: receiptRefresh.publicationRevision, olderProof: true });
      const beforeReplay = read(stateQuery);
      await expect(submitPersonPublication(local.db, requestCompeting)).rejects.toMatchObject({
        message: 'PERSON_PUBLICATION_FAILED',
        cause: { code: 'P0001', message: expect.stringContaining('PERSON_STALE_PUBLICATION') },
      });
      check('stale competing update changes no publication rows', stateQuery, beforeReplay);
      const replay = await submitPersonPublication(local.db, requestA);
      expect(replay).toMatchObject({ replayed: true, publicationRevision: receiptA.publicationRevision });
      check('replay returns its original receipt without rollback or duplication', stateQuery, beforeReplay);
      await verifyLookup([requestRefresh, requestB]);
      check('person receipt to binding completeness', "select jsonb_build_object('receipts',(select count(*) from entity_publication_receipts where manifest->>'registerId'='za-verified-people' and publication_revision is not null),'versions',(select count(*) from entity_publication_binding_versions),'missing',(select count(*) from entity_publication_receipts r where r.manifest->>'registerId'='za-verified-people' and publication_revision is not null and (select count(*) from entity_publication_binding_versions v where v.publication_hash=r.id)<>jsonb_array_length(r.manifest->'identities'))) ", { receipts: 3, versions: 150, missing: 0 });
      const removal = syntheticPersonBatch('A', census(), now, new Map(aIds.map(row => [row.id, receiptRefresh.publicationRevision])));
      removal.archive.people[0].review.aliases = []; removal.archive.people[0].review.distinctFrom = [];
      await expect(submitPersonPublication(local.db, preparePersonPublication(buildPersonCollection(removal.archive)))).rejects.toMatchObject({
        message: 'PERSON_PUBLICATION_FAILED',
        cause: { code: 'P0001', message: expect.stringContaining('PERSON_SURFACE_CORRECTION_REQUIRED') },
      });
      check('silent alias removal is rejected without changing state', stateQuery, beforeReplay);
      const nullReceipt = (identity: string) => `insert into entity_publication_receipts(id,request_sha256,manifest,entities_inserted,bindings_inserted,bindings_reused,connections_inserted) values(${literal(sha256('legacy-' + identity))},${literal(sha256('legacy-request-' + identity))},${jsonLiteral({ registerId: 'za-verified-people', versionId: sha256('unranked-legacy'), identities: [identity] })},0,0,0,0);`;
      expect(local.admin('begin;set role service_role;' + nullReceipt(personIdentityKey(aIds[0].id)) + 'select person_publication_revision();rollback;')).toBe(receiptRefresh.publicationRevision);
      expect(() => local.admin('begin;set role service_role;' + nullReceipt(sha256('stranded-legacy-person')) + 'select person_publication_revision();rollback;')).toThrow('PERSON_LEGACY_RECONCILIATION_REQUIRED');
      check('null historical receipts remain unranked and cannot strand an identity silently', stateQuery, beforeReplay);
      check('all regenerated baseline source rows remain unchanged', baselineSourcesQuery, sourcesBefore);
      expect((await createPublishedCorpusConnector(local.db, Date.now() + 60000)).inventory
        .filter(row => baselineInventory.some(identity => identity.identityKey === row.identityKey))).toEqual(baselineInventory);
      result = 'PASS';
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      await local.close();
      const evidenceRoot = process.env.PERSON_TASK1_EVIDENCE_DIR ?? '/home/lunga/openpulse-evidence/phase37-task1-20261017T161559Z';
      const directory = join(evidenceRoot, 'synthetic-run-' + Date.now());
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(join(directory, 'acceptance.json'), JSON.stringify({ environment: { container: local.container, database: local.database,
        network: 'none' }, fixtureTime: new Date(frozenNow).toISOString(),
        scope: 'synthetic mechanics only; no real-person acceptance', result, checks }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    }
  }, 180000);
});
