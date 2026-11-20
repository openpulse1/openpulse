import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { createEntityEvidenceRepository } from '../lib/entities/repository';
import { authorityKey, sha256 } from '../lib/entities/discovery';

async function main() {
  const [endpoint, manifestPath] = process.argv.slice(2);
  if (!endpoint || !/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint) || !manifestPath) throw new Error('LOCAL_FIXTURE_REQUIRED');
  const raw = readFileSync(manifestPath, 'utf8');
  const manifest = JSON.parse(raw) as { snapshotSha256: string; cases: Array<{ recordId: string; fullName: string; query: string }> };
  const transport: typeof fetch = (input, init) => {
    const url = String(input).replace('/rest/v1/', '/');
    if (!url.startsWith(endpoint + '/')) throw new Error('NONLOCAL_REQUEST_REFUSED');
    const headers = new Headers(init?.headers); headers.delete('authorization');
    return fetch(url, { ...init, headers, redirect: 'error' });
  };
  const db = createClient(endpoint, 'local-evaluation', { global: { fetch: transport }, auth: { persistSession: false } });
  let baselineHits = 0;
  let directoryHits = 0;
  const times: number[] = [];
  const missed: string[] = [];
  for (const item of manifest.cases) {
    const repository = createEntityEvidenceRepository(db);
    const key = authorityKey('za-parliament-members', item.recordId);
    if ((await repository.findQueryIdentities(item.query)).includes(key)) baselineHits++;
    const start = performance.now();
    const profiles = await repository.searchDirectoryProfiles(item.query, Date.now());
    times.push(performance.now() - start);
    for (const profile of profiles) assert.equal(profile.evidence.snapshotSha256, manifest.snapshotSha256);
    if (profiles.some(profile => profile.identityKey === key && profile.name === item.fullName)) directoryHits++;
    else missed.push(item.recordId);
  }
  times.sort((a, b) => a - b);
  console.log(JSON.stringify({ manifestSha256: sha256(raw), cases: manifest.cases.length,
    baselineExactNameHits: baselineHits, directoryRecordAt10: directoryHits, missed,
    p50Ms: Math.round(times[Math.floor(times.length * 0.5)]), p95Ms: Math.round(times[Math.floor(times.length * 0.95)]),
    scope: 'Local directory lookup coverage only; no alias or answer-quality claim', productionWrites: 0 }));
  assert.equal(directoryHits, manifest.cases.length);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
