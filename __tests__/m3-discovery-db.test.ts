import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync, readdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadPublishedRegistry, runEntityDiscovery, type DiscoveryStore } from '../azure/scheduler/src/discovery/worker';
import { institutionHeadAuthorityKey } from '../lib/entities/m2-publication-validator';
import { proposeCanonicalId } from '../lib/entities/publication-package';
import { acceptance } from '../scripts/m3-acceptance';
import { projectRegistry, writeRegistry } from '../scripts/project-m3-registry';

const container = 'm3-local-' + randomUUID();
const docker = ['--host', 'unix:///var/run/docker.sock'];
const m3 = 'supabase/migrations/20261209100000_m3_discovery_worker.sql';
const receipt = 'b'.repeat(64);
const hash = (i: number) => createHash('sha256').update(String(i)).digest('hex');
const literal = (value: unknown) => "'" + JSON.stringify(value).replaceAll("'", "''") + "'::jsonb";
function command(...args: string[]) {
  execFileSync('/usr/bin/docker', [...docker, ...args], { stdio: 'pipe' });
}
function db(input: string) {
  const r = spawnSync('/usr/bin/docker', [...docker, 'exec', '-i', container, 'psql', '-XqAt', '-U', 'postgres',
    '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=terse'], { input, encoding: 'utf8', maxBuffer: 8 << 20 });
  if (r.status !== 0) throw new Error(r.stderr || 'M3_LOCAL_DATABASE_FAILED');
  return r.stdout.trim();
}
function rpc(call: string) {
  return JSON.parse(db('set role openpulse_discovery_worker; select coalesce(public.m3_discovery_' + call + ", 'null'::jsonb)"));
}
const store: DiscoveryStore = {
  readRegistry: async () => rpc('registry()'),
  claim: async (token, limit) => rpc(`claim('${token}',${limit})`),
  finish: async (token, revision, results) => rpc(`finish('${token}','${revision}',${literal(results)})`),
};
const run = () => runEntityDiscovery({ enabled: true, createStore: () => store });
const article = "insert into articles(title,published_at) values ('Firoz Cachalia spoke as Police Minister.', '2026-12-15')";

function cabinetRows(ids: string[]) {
  const facts = [];
  const term = { effectiveDate: null, departureDate: null };
  for (let i = 0; i < 78; i++) {
    const name = ['Senzo Mchunu', 'Firoz Cachalia'][i] ?? 'Member Example ' + i;
    facts.push({ id: i === 1 ? ids[434] : ids[i], kind: 'cabinet_entry', data: {
      name, parliamentKey: i === 1 ? null : hash(i), listedOffice: 'minister', matchType: i === 1 ? 'founder' : 'exact',
      ...(i === 0 ? { hold: 'PORTFOLIO_MISSING', office: null, portfolio: null,
        founderLabel: { office: 'minister', portfolio: 'Police' } } :
        { hold: null, office: 'minister', portfolio: i === 1 ? 'Police' : 'Portfolio ' + i }), ...term } });
  }
  return facts;
}

// Same cardinalities as the two M2 publications. Only the two Police examples use real names.
function fixture() {
  const ids = Array.from({ length: 604 }, () => randomUUID());
  const facts: { id: string | null; kind: string; data: object }[] = [];
  for (let i = 0; i < 434; i++) {
    const name = i === 0 ? 'Senzo Mchunu' : 'Member Example ' + i;
    facts.push({ id: ids[i], kind: 'roster_link', data: { identity: { authorityKey: hash(i), canonicalId: null },
      officialName: name, rosterName: name, house: 'National Assembly', party: 'Party', matchTier: 'exact' } });
  }
  const term = { effectiveDate: null, departureDate: null };
  facts.push(...cabinetRows(ids));
  for (let i = 0; i < 10; i++) facts.push({ id: null, kind: 'roster_departure', data: {
    authorityKey: hash(1000 + i), officialName: 'Former Member', house: 'National Assembly', party: 'Party',
    status: 'left_directory', lastPresent: { capturedAt: '2026-11-01T00:00:00Z', captureSha256: hash(900) } } });
  for (const [kind, count] of Object.entries({ commission_body: 1, commission_participant: 16,
    commission_office_holder: 6, matter_candidate: 1 })) {
    for (let i = 0; i < count; i++) facts.push({ kind, id: ids[450 + i], data: {} });
  }
  facts.push({ id: ids[434], kind: 'office_fact', data: { identity: { authorityKey: null, canonicalId: ids[434] },
    personName: 'Firoz Cachalia', office: 'Acting Minister of Police', status: 'acting', ...term,
    verifiedOn: '2026-11-25', reverifiedOn: '2026-12-11', reviewUntil: '2027-01-06' } });
  return { ids, facts };
}

const { ids, facts } = fixture();
function seed() {
  db(`insert into entities(id,name,slug,type) select v::uuid,v,v,'person' from jsonb_array_elements_text(${literal(ids)}) x(v);
    insert into entity_publication_receipts(id,request_sha256,manifest,entities_inserted,bindings_inserted,
      bindings_reused,connections_inserted,m2_result,created_at)
    select h,h,'{"version":"entity-publication-m2-v1"}',0,0,0,0,'{}',t::timestamptz
    from (values(repeat('a',64),'2026-12-10'),('${receipt}','2026-12-15')) x(h,t);
    insert into entity_m2_fact_versions(record_key,version_sha256,kind,publication_hash,canonical_id,
      capture_sha256,decision_sha256,claim,office_status,review_until)
    select h,h,v->>'kind',case when n=547 then '${receipt}' else repeat('a',64) end,(v->>'id')::uuid,h,h,
      (v-'id') || jsonb_build_object('dependencies','[]'::jsonb,'founderReview',null,'source',
        jsonb_build_object('capturedAt','2026-12-08T10:00:00Z','captureSha256',h,'url','https://example.invalid',
          'locator','example','revoked',false)),case when n=547 then 'acting' end,(v#>>'{data,reviewUntil}')::date
    from jsonb_array_elements(${literal(facts)}) with ordinality x(v,n)
    cross join lateral (select encode(sha256(convert_to(n::text,'UTF8')),'hex') h) k;
    insert into entity_m2_fact_heads select record_key,version_sha256 from entity_m2_fact_versions;`);
}

describe.skipIf(process.env.M3_DISCOVERY_DB_TEST !== 'isolated-local')('M3 isolated publication and discovery', () => {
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
    seed();
    apply(m3);
    apply('supabase/migrations/20261215180000_m2_institution_heads.sql');
  }, 120_000);
  beforeEach(() => {
    db('truncate entity_discovery_v2_queue, entity_discovery_v2_mentions, entity_discovery_v2_registry');
  });
  afterAll(() => command('rm', '-f', container), 30_000);

  it('keeps worker access RPC-only and the writer service-only', () => {
    expect(db(`select string_agg(proname,',' order by proname) from pg_proc where proname like 'm3_%'
      and has_function_privilege('openpulse_discovery_worker',oid,'execute')`)).toBe('m3_discovery_claim,m3_discovery_finish,m3_discovery_registry');
    expect(db(`select count(*) from pg_class where relname like 'entity_discovery_v2_%' and relkind='r'
      and relrowsecurity and not has_table_privilege('openpulse_discovery_worker',oid,'select,insert,update,delete')`)).toBe('3');
    expect(db(`select count(*) from pg_proc where proname like 'm3_%'
      and (has_function_privilege('anon',oid,'execute') or has_function_privilege('authenticated',oid,'execute')
        or not prosecdef or not coalesce(proconfig @> array['search_path=""'],false))`)).toBe('0');
    expect(() => db('set role service_role; select m3_discovery_registry()')).toThrow(/permission denied/);
  });

  it('projects only current published people and rejects collisions and stale receipts', () => {
    expect(db('select count(*) from entity_m2_fact_heads')).toBe('547');
    expect(db('select count(*) from entities')).toBe('604');
    expect(() => writeRegistry(db, 'a'.repeat(64), true)).toThrow(/M3_STALE_RECEIPT/);
    const raw = JSON.parse(db(`select entity_publication_internal.m3_projection_source('${receipt}')`));
    const acting = raw.facts.find((f: {row: {kind: string}}) => f.row.kind === 'office_fact');
    expect(() => projectRegistry({ ...raw, facts: [...raw.facts, { ...acting, id: ids[99] }] })).toThrow(/M3_CANONICAL_COLLISION/);
    expect(writeRegistry(db, receipt, false).result).toBe('plan');
    expect(rpc('registry()')).toBeNull();
    expect(writeRegistry(db, receipt, true).result).toBe('inserted');
    expect(writeRegistry(db, receipt, true).result).toBe('unchanged');
    expect(db('select count(*) from entity_discovery_v2_registry')).toBe('1');
    const published = rpc('registry()');
    expect(JSON.stringify(published)).not.toContain('Mchunu');
    expect(published.input.members).toHaveLength(433);
    expect(published.input.cabinet).toHaveLength(77);
    expect(published.input.heads).toEqual([]);
    const { registry } = loadPublishedRegistry(published);
    expect(registry.people.find(p => p.id === ids[434])?.offices).toEqual([
      { office: 'minister-of-police', status: 'acting', from: '2026-11-25', to: '2027-01-06' }]);
  }, 30_000);

  it('keeps a former MP as an acting head only for the reviewed period', () => {
    const raw = JSON.parse(db(`select entity_publication_internal.m3_projection_source('${receipt}')`));
    const departure = raw.facts.find((f: {row: {kind: string}}) => f.row.kind === 'roster_departure');
    departure.row.data.authorityKey = hash(420);
    raw.facts.push({ id: ids[420], row: { ...departure.row, kind: 'institution_head', data: {
      bodyKey: 'siu', headTitle: 'Head', personName: 'Member Example 420', status: 'acting',
      identity: { canonicalId: ids[420], authorityKey: null }, effectiveDate: '2026-12-01',
      verifiedOn: '2026-12-15', departureDate: '2026-12-20', reviewUntil: '2027-01-01',
    } } });
    const { revision, input, canonicalIds, policeReviewUntil } = projectRegistry(raw);
    expect(input.members.some(m => m.authorityKey === hash(420))).toBe(false);
    const { registry } = loadPublishedRegistry({ revision, input, canonicalIds, policeReviewUntil });
    expect(registry.people.filter(p => p.id === ids[420])).toMatchObject([{ offices: [
      { office: 'head-of-siu', status: 'acting', from: '2026-12-01', to: '2026-12-19' },
    ] }]);
  });

  it('checks a newly allocated head against its authority key before projection', () => {
    const raw = JSON.parse(db(`select entity_publication_internal.m3_projection_source('${receipt}')`));
    const authorityKey = institutionHeadAuthorityKey('siu', 'New Example');
    const id = proposeCanonicalId(authorityKey);
    const head = { id, row: { ...raw.facts[0].row, kind: 'institution_head', data: {
      bodyKey: 'siu', headTitle: 'Head', personName: 'New Example', status: 'substantive',
      identity: { canonicalId: null, authorityKey }, effectiveDate: null, departureDate: null,
      verifiedOn: '2026-12-15', reviewUntil: '2027-01-01',
    } } };
    raw.facts.push(head);
    expect(projectRegistry(raw).canonicalIds['head:siu:new-example']).toBe(id);
    head.id = ids[3];
    expect(() => projectRegistry(raw)).toThrow('M3_INVALID_HEAD');
  });

  it('rejects source drift between planning and inserting', () => {
    const changed = (sql: string) => {
      const output = db(sql);
      const snapshot = JSON.parse(output);
      snapshot.publishedAt = '2026-12-14T00:00:00Z';
      return JSON.stringify(snapshot);
    };
    expect(() => writeRegistry(changed, receipt, true)).toThrow(/M3_SOURCE_CHANGED/);
    expect(rpc('registry()')).toBeNull();
  }, 30_000);

  it('reclaims an expired lease, rejects its old token and saves once through the worker', async () => {
    writeRegistry(db, receipt, true);
    db(article);
    const token = randomUUID();
    const [job] = rpc(`claim('${token}',1)`);
    expect(rpc('claim(gen_random_uuid(),1)')).toEqual([]);
    db("update entity_discovery_v2_queue set lease_until=now()-interval '1 second'");
    expect(() => rpc(`finish('${token}','${receipt}',${literal([{ jobId: job.jobId, error: 'source_missing' }])})`))
      .toThrow(/M3_DISCOVERY_LEASE_LOST/);
    expect(await run()).toMatchObject({ outcome: 'healthy', claimed: 1, saved: 1, parked: 0 });
    expect(await run()).toMatchObject({ claimed: 0 });
    expect(db('select registry_revision from entity_discovery_v2_mentions')).toBe(receipt);
    const exported = (name: string) => JSON.parse(db('begin read only; ' +
      readFileSync('scripts/sql/m3-export-' + name + '.sql', 'utf8') + ' commit;'));
    const pack = acceptance(exported('mentions'), exported('sources'), 'local');
    expect(pack.report.daily).toMatchObject([{ withinBudget: true }]);
    expect(pack.template.records).toHaveLength(1);
  }, 30_000);

  it('allows exactly 8 MiB and defers the next batch to SAST midnight', async () => {
    writeRegistry(db, receipt, true);
    db(article);
    expect(await run()).toMatchObject({ saved: 1 });
    // Reserve all but one equal-sized record. Each article has a UUID and identical text.
    db(`update entity_discovery_v2_mentions set payload_bytes=8388608-payload_bytes; ${article}`);
    expect(await run()).toMatchObject({ saved: 1 });
    expect(db('select sum(payload_bytes) from entity_discovery_v2_mentions')).toBe('8388608');
    db(article);
    expect(await run()).toMatchObject({ outcome: 'warning', reason: 'storage_budget', saved: 0 });
    expect(db('select count(*) from entity_discovery_v2_mentions')).toBe('2');
    expect(db(`select lease_token is null and available_at=date_trunc('day',now(),'Africa/Johannesburg')+interval '24 hours'
      from entity_discovery_v2_queue where state='pending'`)).toBe('t');
  }, 30_000);

  it('measures articles once, resumes partial batches and archives tiered evidence on PG17', async () => {
    expect(db('show server_version_num')).toMatch(/^17/);
    db("insert into articles(title,content) select 'batch', repeat('word ',80) from generate_series(1,4001)");
    const migration = readFileSync('supabase/migrations/20261217220000_article_length_tier.sql', 'utf8');
    db(migration);
    db(migration);
    db('truncate entity_discovery_v2_queue, entity_discovery_v2_mentions');
    expect(db(`insert into articles(title,content) select 'boundary',repeat('<b>x</b>',n)
      from unnest(array[null,59,60,699,700]) n returning content_words,length_tier`))
      .toBe('0|headline\n59|headline\n60|medium\n699|medium\n700|full');
    expect(db("update articles set content=E'<p>a</p>\\tb\\nc' where content_words=700 returning content_words,length_tier"))
      .toBe('3|headline');
    expect(db("update articles set title='other' where title='batch' and id=(select id from articles where title='batch' limit 1) returning length_tier is null"))
      .toBe('t');
    expect(db('select count(*) from entity_discovery_v2_queue')).toBe('5');
    // Route the real script exclusively to the networkless container's socket.
    const dir = mkdtempSync(process.cwd() + '/node_modules/.article-tier-');
    writeFileSync(dir + '/psql', '#!/bin/sh\nexec /usr/bin/docker --host unix:///var/run/docker.sock exec -i ' +
      container + ' psql -U postgres "$@"\n', { mode: 0o700 });
    function backfill(args: string[], input = '', status = 0) {
      const run = spawnSync('/bin/bash', ['scripts/backfill-article-length.sh', ...args], {
        env: { NODE_ENV: 'test', PATH: dir + ':/usr/bin:/bin', PGSERVICE: 'isolated' }, encoding: 'utf8', input });
      expect(run.status).toBe(status);
      return run.stdout;
    }
    const pending = Number(db('select count(*) from articles where length_tier is null'));
    expect(backfill(['plan'])).toContain('pending=' + pending);
    backfill(['apply'], 'no\n', 2);
    expect(Number(db('select count(*) from articles where length_tier is null'))).toBe(pending);
    const first = backfill(['apply', '1'], 'yes\n');
    expect(first).toContain('rows=2000 batches=1');
    const resumed = backfill(['apply'], 'yes\n');
    expect(resumed).toContain('rows=' + (pending - 2000) + ' batches=2');
    process.stdout.write('TIER_BENCH ' + [first, resumed].map(v => v.trim().split('\n').at(-1)).join(' ') + '\n');
    expect(backfill(['apply'], 'yes\n')).toContain('rows=0 batches=0');
    expect(db("select count(*) from articles where title='batch' and length_tier='medium'")).toBe('4000');
    expect(db('select count(*) from entity_discovery_v2_queue')).toBe('5');
    db('truncate entity_discovery_v2_queue, entity_discovery_v2_mentions');
    writeRegistry(db, receipt, true);
    db(article);
    const tierStore: DiscoveryStore = { ...store,
      claim: async (token, limit) => rpc(`claim_tier('${token}',${limit})`),
      finish: async (token, revision, results) => rpc(`finish_tier('${token}','${revision}',${literal(results)})`),
    };
    expect(await runEntityDiscovery({ enabled: true, lengthTierEnabled: true, createStore: () => tierStore }))
      .toMatchObject({ saved: 1, parked: 0 });
    expect(db(`select extraction_version,payload->>'lengthTier',
      not exists(select from jsonb_array_elements(payload->'entries') e where e->>2='0')
      from entity_discovery_v2_mentions`)).toBe('entity-extraction-v2.4|headline|t');
    db(article);
    expect(await run()).toMatchObject({ saved: 1, parked: 0 });
  }, 90_000);
});
