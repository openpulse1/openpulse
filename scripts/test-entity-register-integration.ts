import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { parseParliamentMembers, PARLIAMENT_POLICY, validateCollection, type RegisterCollection } from '../lib/entities/connectors/parliament';
import { createEntityEvidenceRepository, storeRegisterCollection } from '../lib/entities/repository';
import { loadQueryEntityEvidence } from '../lib/entities/runtime';
import { authorityKey } from '../lib/entities/discovery';
import { normalizeEntityName } from '../lib/ai/entity-name-matcher';

async function main() {
  const [endpoint, path] = process.argv.slice(2);
  if (!endpoint || !/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint) || !path) throw new Error('LOCAL_DATABASE_AND_COLLECTION_REQUIRED');
  const transport: typeof fetch = (input, init) => {
    const url = String(input).replace('/rest/v1/', '/');
    if (!url.startsWith(endpoint + '/')) throw new Error('NONLOCAL_REQUEST_REFUSED');
    const headers = new Headers(init?.headers);
    headers.delete('authorization');
    return fetch(url, { ...init, headers, redirect: 'error' });
  };
  const db = createClient(endpoint, 'isolated-local-test', { global: { fetch: transport }, auth: { persistSession: false } });
  const collection = validateCollection(JSON.parse(readFileSync(path, 'utf8')) as RegisterCollection);
  const checks: string[] = [];
  const first = await storeRegisterCollection(db, collection);
  assert.equal(first.records, collection.snapshot.records.length); checks.push('real roster stored');
  const { data: stored, error: readError } = await db.from('entity_register_versions').select('collection').eq('id', first.version).single();
  assert.equal(readError, null); assert.deepEqual(stored?.collection, collection); checks.push('entire source archive read back unchanged');
  const { data: names, error: namesError } = await db.from('entity_register_names').select('identity_key,record_id,normalized_name').eq('version_id', first.version).order('record_id').limit(1000);
  assert.equal(namesError, null);
  const expectedNames = collection.snapshot.records.map(record => ({ identity_key: authorityKey(collection.snapshot.registerId, record.authorityId),
    record_id: record.recordId, normalized_name: normalizeEntityName(record.name) }));
  const byId = (a: { record_id: string }, b: { record_id: string }) => a.record_id.localeCompare(b.record_id);
  assert.deepEqual(names?.sort(byId), expectedNames.sort(byId)); checks.push('every indexed identity reconciles with source');
  const replay = await storeRegisterCollection(db, collection);
  assert.equal(replay.advanced, false); assert.equal(replay.version, first.version); checks.push('exact replay');
  const name = collection.snapshot.records[0].name;
  const repository = createEntityEvidenceRepository(db);
  assert.equal((await repository.findQueryIdentities(`Who is ${name}?`)).length, 1); checks.push('indexed full-name lookup');
  process.env.ENTITY_DISCOVERY_ENABLED = 'true';
  const started = performance.now();
  const evidence = await loadQueryEntityEvidence(db, `Who is ${name}?`);
  const elapsed = performance.now() - started;
  assert.equal(evidence.length, 1); assert.equal(evidence[0].profile.name, name);
  assert.equal(evidence[0].profile.role, null); assert.equal(evidence[0].passages.length, 0); checks.push('shared runtime reads real stored source');
  const older = parseParliamentMembers(collection.raw, new Date(Date.parse(collection.snapshot.retrievedAt) - 1000).toISOString());
  assert.equal((await storeRegisterCollection(db, older)).advanced, false); checks.push('late older run cannot roll back current version');
  const { data: head, error } = await db.from('entity_register_heads').select('version_id').eq('register_id', PARLIAMENT_POLICY.registerId).single();
  assert.equal(error, null); assert.equal(head?.version_id, first.version);
  const { error: mutation } = await db.from('entity_register_versions').update({ collection: {} }).eq('id', first.version);
  assert.ok(mutation); checks.push('source archives append only');
  const { error: revoke } = await db.from('entity_register_heads').update({ revoked: true }).eq('register_id', PARLIAMENT_POLICY.registerId);
  assert.equal(revoke, null);
  assert.deepEqual(await loadQueryEntityEvidence(db, name), []); checks.push('revocation withdraws evidence');
  const newer = parseParliamentMembers(collection.raw, new Date().toISOString());
  assert.equal((await storeRegisterCollection(db, newer)).advanced, false); checks.push('refresh cannot undo revocation');
  console.log(JSON.stringify({ checksPassed: checks.length, checks, realRecords: first.records, lookupMs: Math.round(elapsed), productionWrites: 0 }));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
