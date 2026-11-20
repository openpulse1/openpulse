import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { createEntityEvidenceRepository, storeRegisterCollection } from '../lib/entities/repository';
import { searchDirectoryProfiles, loadQueryEntityEvidence } from '../lib/entities/runtime';
import { CORPUS_PAGE_SIZE, scanCorpusBatch } from '../lib/entities/corpus-discovery';
import type { RegisterCollection } from '../lib/entities/connectors/parliament';

async function main() {
  const [endpoint, file] = process.argv.slice(2);
  if (!endpoint || !/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint) || !file) throw new Error('LOCAL_FIXTURE_REQUIRED');
  const transport: typeof fetch = (input, init) => {
    const url = String(input).replace('/rest/v1/', '/');
    if (!url.startsWith(endpoint + '/')) throw new Error('NONLOCAL_REQUEST_REFUSED');
    const headers = new Headers(init?.headers); headers.delete('authorization');
    return fetch(url, { ...init, headers, redirect: 'error' });
  };
  const db = createClient(endpoint, 'local-fixture', { global: { fetch: transport }, auth: { persistSession: false } });
  const checks: string[] = [];
  const collection = JSON.parse(readFileSync(file, 'utf8')) as RegisterCollection;
  await storeRegisterCollection(db, collection);
  process.env.ENTITY_DISCOVERY_ENABLED = 'true';
  const directoryStart = performance.now();
  const rosterName = collection.snapshot.records.find(record => /^[A-Z][a-z]+ [A-Z][a-z]+ [A-Z][a-z]+$/.test(record.name))?.name;
  assert.ok(rosterName, 'Fixture requires a three-component roster name');
  const parts = rosterName.split(' ');
  const shortName = parts[0] + ' ' + parts[2];
  const profiles = await searchDirectoryProfiles(db, shortName);
  const directoryMs = Math.round(performance.now() - directoryStart);
  assert.equal(profiles.length, 1); assert.equal(profiles[0].name, rosterName);
  checks.push('short-component search returns the exact sourced full name');
  assert.deepEqual(await loadQueryEntityEvidence(db, `Who is ${shortName}?`), []);
  checks.push('directory browsing does not assert an alias in agent identity resolution');
  const documents = Array.from({ length: 100 }, (_, index) => ({
    id: `00000000-0000-0000-0000-${(index + 1).toString(16).padStart(12, '0')}`,
    source_url: 'https://example.org/document', content: `😀 ${rosterName} met Lindiwe Mokoena.`,
    published_at: '2026-10-12T00:00:00Z', page_start: index + 1, page_end: index + 1,
  }));
  const { error: seedError } = await db.from('knowledge_chunks').insert(documents);
  assert.equal(seedError, null);
  const start = performance.now();
  const first = await scanCorpusBatch(db, 'knowledge_chunks', Date.now() + 40000);
  const scanMs = Math.round(performance.now() - start);
  assert.deepEqual({ source: first.source, records: first.records, observations: first.observations, pages: first.pages, sweepComplete: first.sweepComplete }, { source: 'knowledge_chunks', records: 100, observations: 200, pages: Math.ceil(documents.length / CORPUS_PAGE_SIZE) + 1, sweepComplete: true });
  checks.push('real database scan covers every source row across keyset pages');
  const second = await scanCorpusBatch(db, 'knowledge_chunks', Date.now() + 40000);
  assert.deepEqual(second, first);
  const { data: observations, error: readError } = await db.from('entity_discovery_observations').select('payload').limit(1000);
  assert.equal(readError, null); assert.equal(observations?.length, 200);
  checks.push('second sweep replays without duplicate observations');
  for (const { payload } of observations ?? []) {
    assert.equal(payload.clientVisible, false); assert.equal(payload.state, 'unresolved');
    assert.equal(payload.sourceClass, 'document'); assert.equal(payload.sourceUrl, 'https://example.org/document');
    assert.equal(Array.from(payload.text).slice(payload.start, payload.end).join(''), payload.name);
    const document = documents.find(row => payload.sourceRecordId === `${row.id}:0`);
    assert.ok(document); assert.equal(payload.pageStart, document.page_start);
  }
  checks.push('every Unicode span, source record and physical page reconciles');
  const { error: updateError } = await db.from('knowledge_chunks').update({ content: 'New Person spoke.' }).eq('id', documents[0].id);
  assert.equal(updateError, null);
  await scanCorpusBatch(db, 'knowledge_chunks', Date.now() + 40000);
  const { data: changed } = await db.from('entity_discovery_observations').select('payload').eq('normalized_name', 'new person');
  assert.equal(changed?.length, 1); checks.push('later sweeps discover edited source records');
  const repository = createEntityEvidenceRepository(db);
  await repository.loadIdentitySource(profiles[0].identityKey);
  assert.ok((await repository.loadPassageMentions(profiles[0].identityKey, 5)).length > 0);
  const { error: correctionError } = await db.from('knowledge_chunks').update({ content: 'The earlier identification was corrected.' })
    .in('id', documents.map(document => document.id));
  assert.equal(correctionError, null);
  assert.deepEqual(await repository.loadPassageMentions(profiles[0].identityKey, 5), []);
  checks.push('archived mentions of corrected sources cannot supply current passage evidence');
  const { error: revokeError } = await db.from('entity_register_heads').update({ revoked: true }).eq('register_id', collection.snapshot.registerId);
  assert.equal(revokeError, null); assert.deepEqual(await searchDirectoryProfiles(db, shortName), []);
  checks.push('revoked directories disappear from component search');
  console.log(JSON.stringify({ checksPassed: checks.length, checks, directoryMs, scanMs, fixtureRecords: 100,
    realDirectoryRecords: collection.snapshot.records.length, productionWrites: 0 }));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
