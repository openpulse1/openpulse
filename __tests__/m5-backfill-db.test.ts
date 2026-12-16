import { execFileSync, spawnSync } from 'node:child_process';
import { recordSql } from '../scripts/m4-founder';
import { reviewSheet, signDecision, verifyDecision } from '../scripts/m4-review';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execute } from '../scripts/m5-backfill';
import { hash } from '../lib/entities/m5-backfill';

const container = 'm5-local-' + randomUUID();
const docker = ['--host', 'unix:///var/run/docker.sock'];
const m3 = 'supabase/migrations/20261209100000_m3_discovery_worker.sql';
const literal = (value: unknown) => "'" + JSON.stringify(value).replaceAll("'", "''") + "'::jsonb";
function command(...args: string[]) {
  execFileSync('/usr/bin/docker', [...docker, ...args], { stdio: 'pipe' });
}
function db(input: string) {
  const r = spawnSync('/usr/bin/docker', [...docker, 'exec', '-i', container, 'psql', '-XqAt', '-U', 'postgres',
    '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=terse'], { input, encoding: 'utf8', maxBuffer: 8 << 20 });
  if (r.status !== 0) throw new Error(r.stderr || 'M5_LOCAL_DATABASE_FAILED');
  return r.stdout.trim();
}

describe.skipIf(process.env.M5_BACKFILL_DB_TEST !== 'isolated-local')('M5 historical staging', { timeout: 90000 }, () => {
  beforeAll(() => {
    command('run', '-d', '--pull=never', '--rm', '--network', 'none', '--name', container,
      '--tmpfs', '/var/lib/postgresql/data', '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
      'postgres:17-alpine', '-c', 'listen_addresses=', '-c', 'fsync=off');
    for (let i = 0; i < 120; i++) {
      try {
        command('exec', container, 'sh', '-c', 'test "$(cat /proc/1/comm)" = postgres && pg_isready -q -U postgres');
        break;
      } catch {
        if (i === 119) throw new Error('LOCAL_POSTGRES_START_TIMEOUT');
        execFileSync('/usr/bin/sleep', ['0.25']);
      }
    }
    const apply = (file: string) => db(readFileSync(file, 'utf8'));
    apply('__tests__/fixtures/rehearsal-checks/base.sql');
    db("alter type entity_type rename value 'party' to 'political_party'; grant update on entities to service_role");
    const files = readdirSync('supabase/migrations').filter(f => f.endsWith('.sql')
      && f >= '20261011235649_entity_discovery_internal_staging.sql' && f <= '20261120090000_entity_identity_predicate_scope.sql'
      && !['20261107010000_narrative_one_active_shift.sql', '20261119090000_scheduler_source_health.sql'].includes(f));
    for (const f of files.sort()) apply('supabase/migrations/' + f);
    apply('__tests__/fixtures/rehearsal-checks/policies.sql');
    apply('supabase/migrations/20261210110000_m2_entity_publication.sql');
    db(`create role authenticator; create role openpulse_discovery_worker nologin noinherit;
      create function openpulse_data_api_guard() returns void language sql as 'select null::void';
      create table official_document_versions(source_key text,native_id text,raw_sha256 text,metadata_sha256 text,
        download_reference text,parser_version text,extraction_status text,pages jsonb,metadata jsonb);`);
    apply(m3);

    apply('supabase/migrations/20261215180000_m2_institution_heads.sql');
    for (let i = 0; i < 2; i++) apply('supabase/migrations/20261215200000_m4_review.sql');
    for (let i = 0; i < 2; i++) apply('supabase/migrations/20261216190000_m5_backfill.sql');
  }, 180_000);
  afterAll(() => command('rm', '-f', container), 30_000);

  it('uses only the service interface and stages people, matters and M4 items once', () => {
    expect(() => db("set role anon; select m5_page('x')")).toThrow(/permission denied/);
    expect(() => db("set role authenticated; select m5_sample('x','[]')")).toThrow(/permission denied/);
    expect(() => db('set role service_role; select * from entity_m5_records')).toThrow(/permission denied/);
    const person = randomUUID(), article = randomUUID(), matter = randomUUID();
    const key = hash('member'), day = '2024-01-01', name = 'Test Person';
    const input = { members: [{ authorityKey: key, officialName: name, rosterName: name, party: 'ANC' }],
      cabinet: [{ name, office: 'minister', portfolio: 'Police', personKey: key }],
      police: [{ personName: name, office: 'Police', status: 'substantive', personKey: key,
        effectiveDate: null, departureDate: null }], heads: [],
      cabinetCapturedOn: day, policeVerifiedOn: day, headsVerifiedOn: day };
    const title = 'Minister of Police Test Person spoke. Unknown Person arrived. court gauteng case REF/7';
    db(`insert into entities(id,name,slug,type) values ('${person}','Test Person','test-person','person'),
        ('${matter}','Example inquiry','example-inquiry','matter');
      insert into entity_discovery_v2_registry values ('${hash('published')}',now(),'2026-12-31',
        ${literal(input)},${literal({ ['mp:' + key]: person })});
      insert into articles(id,title,platform,published_at) values ('${article}','${title}','rss','2025-02-01');
      insert into entity_matter_anchors(entity_id,issuing_authority,jurisdiction,record_type,reference,
        normalized_reference,source_identity,source_record_id,source_sha256)
        values ('${matter}','court','gauteng','case','REF/7','REF-7','articles','${article}','${hash(title)}');
      insert into official_document_versions values ('x','example','a','b','local','v1','ready_for_review',
        '[{"text":"court gauteng case REF/7"}]','{"publication_date":"2024-05-01"}');`);
    let last = '';
    const client = { exportJson: (s: string) => JSON.parse(db('begin read only; ' + s + '; commit;')),
      write: (s: string) => { last = s; return db(s); } };
    expect(() => db('select entity_publication_internal.m5_charge(1048577)')).toThrow(/M5_STORAGE_STOP/);
    const seed = hash('seed');
    const plan = execute(client, seed, 'stage');
    expect(plan).toMatchObject({ dryRun: true, planned: 2, written: 0, candidates: 3 });
    expect(db('select count(*) from entity_m5_records')).toBe('0');
    expect(() => execute(client, seed, 'sample')).toThrow(/M5_INCOMPLETE/);
    expect(execute(client, seed, 'stage', plan.run, 512)).toMatchObject({ stopped: true, written: 0 });
    expect(execute(client, seed, 'stage', plan.run)).toMatchObject({ written: 2 });
    expect(db(last)).toBe('0');
    expect(execute(client, seed, 'stage', plan.run)).toMatchObject({ complete: true, written: 0 });
    expect(db("select count(*) from entities where type='person'")).toBe('1');
    expect(db("select count(*) from entity_m4_queue where item->>'origin'='ambiguous'")).not.toBe('0');
    expect(db(`select count(*) from entity_dependents_complete('entity','${person}') where dependent_kind='mention'`)).toBe('1');
    expect(db(`select count(*) from entity_dependents_complete('matter','${matter}') where dependent_kind='mention'`)).toBe('2');
    expect(db(`select count(*) from entity_m5_candidates c where target is not null and
      (select count(*) from entity_dependencies d where d.dependent_id=c.id)<3`)).toBe('0');
    expect(execute(client, seed, 'sample', plan.run)).toMatchObject({ written: 3, status: 'INCOMPLETE' });
    expect(execute(client, seed, 'sample', plan.run)).toMatchObject({ written: 0 });
    expect(db("select count(*) from entity_m4_queue where item->>'origin'='sample'")).toBe('3');
    const open = JSON.parse(db(readFileSync('scripts/sql/m4-export-review.sql', 'utf8')));
    const sources = JSON.parse(db(readFileSync('scripts/sql/m5-review-sources.sql', 'utf8')));
    expect(reviewSheet(open, sources)).toContain('court gauteng case REF/7');
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    for (const entry of open) {
      if (entry.item.origin !== 'sample') continue;
      const signed = signDecision({ version: 'm4-founder-v1', reviewer: 'founder', action: 'accept',
        item: entry.id, previous: null, reviewedAt: db("select to_char(clock_timestamp() at time zone 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"), evidence: 'Fixture passage',
        note: 'Checked frozen target', accuracy: 'correct', person: entry.item.candidates[0] ?? null,
        targets: [], changes: [] }, privateKey);
      db(recordSql(signed, verifyDecision(signed, publicKey)));
    }
    expect(execute(client, seed, 'sample')).toMatchObject({ precision: 1, interval95: [1, 1], status: 'PRECISION_MET' });
    db(`update articles set title='Changed' where id='${article}'`);
    expect(() => execute(client, seed, 'stage', plan.run)).toThrow('FREEZE_CHANGED');
  });
});
