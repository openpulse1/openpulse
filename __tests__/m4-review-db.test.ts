import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { randomUUID, createHash, generateKeyPairSync } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authorityKey, sha256 } from '@/lib/entities/discovery';
import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';
import { parseParliamentMembers } from '@/lib/entities/connectors/parliament';
import { preparePublication, publicationHash, PUBLICATION_FILES, serializePublication } from '@/lib/entities/publication-package';
import { reviewSheet, signDecision, verifyDecision, weeklyReport } from '../scripts/m4-review';
import { review as guidedReview, recordSql } from '../scripts/m4-founder';
import { runAdmissionTransaction, scheduledBatch } from '../azure/scheduler/src/discovery/admission-core';
import { admissionPlan, founderDay, readAdmission } from '../scripts/m4-admission';
import { workload, shortlist } from '../lib/entities/m4-admission';
import { statement } from '../scripts/lib/m4-psql';
import { mkdtempSync, readdirSync as listDir } from 'node:fs';
import { tmpdir } from 'node:os';

const container = 'm4-local-' + randomUUID();
const docker = ['--host', 'unix:///var/run/docker.sock'];
const m3 = 'supabase/migrations/20261209100000_m3_discovery_worker.sql';
const receipt = 'b'.repeat(64);
const hash = (i: number) => createHash('sha256').update(String(i)).digest('hex');
const literal = (value: unknown) => "'" + JSON.stringify(value).replaceAll("'", "''") + "'::jsonb";
function command(...args: string[]) {
  execFileSync('/usr/bin/docker', [...docker, ...args], { stdio: 'pipe' });
}
function db(input: string, database = 'postgres') {
  const r = spawnSync('/usr/bin/docker', [...docker, 'exec', '-i', container, 'psql', '-d', database, '-XqAt', '-U', 'postgres',
    '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=terse'], { input, encoding: 'utf8', maxBuffer: 8 << 20 });
  if (r.status !== 0) throw new Error(r.stderr || 'M4_LOCAL_DATABASE_FAILED');
  return r.stdout.trim();
}

describe.skipIf(process.env.M4_REVIEW_DB_TEST !== 'isolated-local')('M4 isolated founder review', { timeout: 90000 }, () => {
  let socket: string;
  beforeAll(() => {
    socket = join(mkdtempSync(join(tmpdir(), 'm4-private-')), 'socket');
    mkdirSync(socket);
    command('run', '-v', socket + ':/var/run/postgresql', '-d', '--pull=never', '--rm', '--network', 'none', '--name', container,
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
    db('create database admission template postgres');
    db('create database lookup template postgres');
    for (let i = 0; i < 2; i++) apply('supabase/migrations/20261215200000_m4_review.sql');
  }, 180_000);
  afterAll(() => command('rm', '-f', container), 30_000);

  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const service = (sql: string) => db('set role service_role; ' + sql);
  const read = (name: string) => readFileSync('scripts/sql/m4-export-' + name + '.sql', 'utf8');
  const output = (name: string, data: unknown) => {
    if (process.env.M4_TEST_OUTPUT) writeFileSync(join(process.env.M4_TEST_OUTPUT, name),
      typeof data === 'string' ? data : JSON.stringify(data, null, 2), { flag: 'wx', mode: 0o600 });
  };
  function prepare(item: string, fields: object) {
    const signed = signDecision({ item, version: 'm4-founder-v1', reviewer: 'founder', previous: null,
      reviewedAt: new Date().toISOString(), evidence: 'Fixture register and testimony', note: 'Reviewed each passage',
      accuracy: 'unscored', person: null, targets: [], changes: [], ...fields }, privateKey);
    const digest = verifyDecision(signed, publicKey);
    const sql = `select public.m4_decide(${literal(signed)})`;
    return { signed, digest, apply: () => service(sql),
      pin: () => db(`insert into entity_publication_internal.m4_approvals values ('${digest}')`) };
  }

  function publishMember() {
    const raw = readFileSync('__tests__/fixtures/entity-publication/minimal-capture.html', 'utf8');
    const collection = parseParliamentMembers(raw, new Date(Date.now() - 60000).toISOString());
    const names = collection.snapshot.records.map(r => ({
      identityKey: authorityKey(collection.snapshot.registerId, r.authorityId),
      recordId: r.recordId, normalizedName: normalizeEntityName(r.name),
    }));
    service(`select public.store_entity_register(${literal(collection)},${literal(names)})`);
    const { sourceUrl, sourceSha256, snapshotSha256, retrievedAt, revoked } = collection.receipt;
    const publication = preparePublication({ registerCaptures: [{ raw, sourceUrl, sourceSha256, snapshotSha256, retrievedAt, revoked }],
      canonicalEntities: [], implementationSha256: hash(5) });
    const outputs = serializePublication(publication);
    const p = { publicationHash: publicationHash(publication), manifest: publication.manifest, canonicalJson: '[]', collection,
      files: Object.fromEntries(PUBLICATION_FILES.map(file => [file, outputs.get(file)])) };
    service(`select public.publish_entity_publication(${literal(p)})`);
    return db("select id from entities where name='Test Person One'");
  }

  function seedGraph(root: string) {
    const matter = randomUUID(), article = randomUUID();
    const title = 'Test Person One addressed Parliament. Test Person One testified as a witness. One met Unknown Person.';
    const other = db("select id from entities where name='Test Person Two'");
    const surname = title.indexOf('One met');
    const start = title.indexOf('Unknown');
    const payload = { v: 1, source: 'articles', sourceSha256: sha256(title), recordId: article,
      entries: [['Test Person One', 0, 0, root, [0], [0, 15, 38, 53]], ['One', 0, 1, root + '|' + other, [1], [surname, surname + 3]],
        ['Unknown Person', 0, 3, null, [2], [start, start + 14]]] };
    db(`insert into entities(id,name,slug,type) values ('${matter}','Example inquiry','inquiry','matter');
      insert into articles(id,url,title,platform,published_at) values ('${article}','https://example.invalid','${title}','rss',now());
      insert into entity_matter_participants(matter_id,entity_id,role,level,source_identity,source_record_id,source_sha256,span_start,span_end)
        values ('${matter}','${root}','witness','confirmed','articles','${article}','${sha256(title)}',38,53);
      -- As in the connection-chain fixture, seed a historical proof without replaying extraction.
      insert into entity_discovery_observations(id,source_identity,content_sha256,normalized_name,payload)
        values ('${hash(8)}','articles','${sha256(title)}','test person one','{"state":"unresolved","clientVisible":false}');
      alter table entity_evidence_connections disable trigger entity_evidence_connections_immutable;
      insert into entity_evidence_connections(id,observation_id,identity_key,allocation_version_id,published_at,
        source_identity,source_record_id,body)
        select '${hash(9)}','${hash(8)}',identity_key,version_id,now(),'articles','${article}',
          jsonb_build_object('id','${hash(9)}','observationId','${hash(8)}','identityKey',identity_key,
            'allocationVersionId',version_id,'sourceIdentity','articles','sourceRecordId','${article}','publishedAt',now())
        from entity_authority_bindings where entity_id='${root}';
      alter table entity_evidence_connections enable trigger entity_evidence_connections_immutable;
      insert into entity_discovery_v2_registry values ('${receipt}',now(),current_date,'{}',${literal({ root, other })});
      insert into entity_discovery_v2_mentions(job_id,registry_revision,extraction_version,resolver_version,payload,payload_bytes)
        select job_id,'${receipt}','synthetic','synthetic',${literal(payload)},octet_length(${literal(payload)}::text)+128
        from entity_discovery_v2_queue where article_id='${article}';
      update entity_discovery_v2_queue set state='saved' where article_id='${article}';
      insert into entity_discovery_v2_queue(source,record_id,article_id,state,error_code)
        values ('articles','parked-fixture',gen_random_uuid(),'parked','source_missing');
      insert into entity_m2_fact_versions(record_key,version_sha256,kind,publication_hash,canonical_id,capture_sha256,decision_sha256,claim)
        select '${hash(1)}','${hash(2)}','office_fact',id,'${root}','${hash(3)}','${hash(4)}','{"fixture":"parliament"}'
        from entity_publication_receipts limit 1;
      insert into entity_m2_fact_heads values ('${hash(1)}','${hash(2)}');
      insert into entity_dependencies(dependent_kind,dependent_id,depends_on_kind,depends_on_id)
        select 'fact','${hash(2)}','authority_binding',identity_key from entity_authority_bindings where entity_id='${root}';
      insert into entity_dependencies(dependent_kind,dependent_id,depends_on_kind,depends_on_id)
        values ('fact','${hash(2)}','entity','${root}'),('summary','fixture-summary','fact','${hash(2)}');`);
    const jobs = JSON.parse(db("select jsonb_agg(jsonb_build_object('id',job_id::text) order by job_id) from entity_discovery_v2_queue where state in ('saved','parked')"));
    jobs[0].unmatched = { 3: [hash(111), hash(112)] };
    jobs[0].choices = { 2: { key: hash(70), ids: [root, other].sort() } };
    service(`select m4_admit(${literal({ revision: receipt, jobs })})`);
    return [{ source: 'articles', recordId: article, text: title }];
  }

  it('decouples M3 saves, groups concurrently and rechecks only outstanding jobs', async () => {
    const sql = (q: string) => db(q, 'admission');
    const reader = { exportJson: (q: string) => JSON.parse(sql('begin read only; ' + q + '; commit;')) };
    const active = randomUUID(), second = randomUUID(), key = hash(71);
    const name = 'Alphatest Betatest';
    const input = { members: [{ authorityKey: key, officialName: name, rosterName: name, party: 'ANC' }],
      cabinet: [{ name, office: 'minister', portfolio: 'Police', personKey: key }],
      police: [{ personName: name, office: 'Police', status: 'substantive', personKey: key,
        effectiveDate: null, departureDate: null }], heads: [],
      cabinetCapturedOn: '2024-01-01', policeVerifiedOn: '2024-01-01', headsVerifiedOn: '2024-01-01' };
    const ids = { ['mp:' + key]: active };
    sql(`insert into entities(id,name,slug,type) values ('${active}','Fixture one','first','person'),
      ('${second}','Fixture two','second','person');
      insert into entity_discovery_v2_registry values ('${receipt}','2024-01-01','2027-01-01',${literal(input)},${literal(ids)});
      insert into articles(title,platform,published_at,source_name)
        select 'Fixture record','rss','2026-12-15','outlet'||i%2 from generate_series(1,50) i;
      insert into entity_discovery_v2_mentions(job_id,registry_revision,extraction_version,resolver_version,payload,payload_bytes,saved_at)
      select job_id,'${receipt}','fixture','fixture',jsonb_build_object('entries',
        (select jsonb_agg(jsonb_build_array('Unknown'||q.job_id||'x'||i,0,2,null,'[7]'::jsonb,'[0,4]'::jsonb))
          from generate_series(1,100) i) || '[["Betatest",0,2,null,[3,10],[0,4]],["Laterword",0,3,null,[2],[4,8]]]'::jsonb,
        'sourceSha256','${hash(72)}'),2048,'2026-12-15' from entity_discovery_v2_queue q;
      update entity_discovery_v2_queue set state='saved';`);
    const before = readAdmission(reader, 'workload', '2026-12-14');
    expect(workload(before.jobs, before.registry, '2026-12-14')[1]).toMatchObject({ tickets: 1, groups: 1, shortlist: 1 });
    sql(readFileSync('supabase/migrations/20261215200000_m4_review.sql', 'utf8'));
    const data = readAdmission(reader, 'admit');
    expect(data.jobs).toHaveLength(50);
    const asyncSql = (query: string) => new Promise<void>((resolve, reject) => {
      const child = spawn('/usr/bin/docker', [...docker, 'exec', '-i', container, 'psql', '-XqAt', '-U', 'postgres',
        '-d', 'admission', '-v', 'ON_ERROR_STOP=1'], { stdio: ['pipe', 'ignore', 'ignore'] });
      child.once('error', reject);
      child.once('exit', status => status ? reject(Error('ISOLATED_SQL_FAILED')) : resolve());
      child.stdin.end(query);
    });
    const part = (start: number, end: number) => admissionPlan({ ...data, jobs: data.jobs.slice(start, end) }).sql;
    await Promise.all([asyncSql(part(0, 25)), asyncSql(part(25, 50))]);
    expect(sql(part(0, 50))).toBe('0');
    expect(sql(part(0, 50))).toBe('0');
    expect(sql('select count(*),sum(occurrences),max(jsonb_array_length(examples)) from entity_m4_groups')).toBe('1|50|5');
    expect(sql('select count(*) from entity_m4_queue')).toBe('1');
    expect(readAdmission(reader, 'admit').jobs).toHaveLength(0);
    const weekly = readAdmission(reader, 'weekly', '2026-12-14');
    expect(shortlist(weekly.jobs, weekly.registry)).toHaveLength(1);
    const newKey = hash(73);
    const revised = { ...input, members: [...input.members, { authorityKey: newKey,
      officialName: 'Fixture Laterword', rosterName: 'Fixture Laterword', party: 'ANC' }] };
    sql(`insert into entity_discovery_v2_registry values ('${hash(74)}','2025-01-01','2027-01-01',
      ${literal(revised)},${literal({ ...ids, ['mp:' + newKey]: second })});`);
    expect(readAdmission(reader, 'admit').jobs).toHaveLength(0);
    expect(sql(admissionPlan(readAdmission(reader, 'recheck')).sql)).toBe('50');
    expect(sql('select count(*),sum(occurrences) from entity_m4_groups')).toBe('2|100');
    expect(readAdmission(reader, 'recheck').jobs).toHaveLength(0);
    const token = randomUUID();
    sql(`insert into articles(title,platform,published_at) values('Latest','rss',now());
      update entity_discovery_v2_queue set lease_token='${token}',lease_until=now()+interval '5 minutes' where state='pending';`);
    const lock = asyncSql('begin; lock table entity_m4_queue in access exclusive mode; select pg_sleep(3); commit;');
    for (let i = 0; i < 30; i++) {
      if (sql("select count(*) from pg_locks where relation='entity_m4_queue'::regclass and granted and mode='AccessExclusiveLock'") === '1') break;
      await new Promise(resolve => setTimeout(resolve, 50));
      if (i === 29) throw Error('MISSING_TEST_LOCK');
    }
    expect(sql(`set lock_timeout='200ms'; select m3_discovery_finish('${token}','${hash(74)}',
      jsonb_build_array(jsonb_build_object('jobId',job_id,'payload',jsonb_build_object(
      'v',1,'source',source,'recordId',record_id,'sourceSha256','${hash(70)}',
      'extraction','entity-extraction-v2.3+entity-resolver-v2.0','entries','[["Betatest",0,2,null,[3],[0,4]]]'::jsonb,
      'dropped','{}'::jsonb))))->>'saved' from entity_discovery_v2_queue where lease_token='${token}'`)).toBe('1');
    await lock;
    const latest = readAdmission(reader, 'admit');
    expect(latest.jobs).toHaveLength(1);
    expect(() => sql(admissionPlan({ ...latest, revision: receipt }).sql)).toThrow('M4_REVISION');
    expect(sql('select count(*) from entity_discovery_v2_mentions')).toBe('51');
    expect(sql(admissionPlan(latest).sql)).toBe('1');
    expect(sql("select sum(occurrences) from entity_m4_groups")).toBe('101');
    expect(sql(`select count(*) from pg_class where relname like 'entity_m4_%' and relkind='r'
      and (not relrowsecurity or has_table_privilege('anon',oid,'select,insert,update,delete')
      or has_table_privilege('authenticated',oid,'select,insert,update,delete'))`)).toBe('0');
  }, 180000);

  it('upgrades the complete old body and admits the quoted seventh entry manually and on the timer', () => {
    const sql = (q: string) => db(q, 'lookup');
    const migration = readFileSync('supabase/migrations/20261215200000_m4_review.sql','utf8');
    const probe = execFileSync('/bin/bash',['scripts/entities/rehearsal-migrate.sh','probes'],{encoding:'utf8'})
      .split('\n')[1].split('|').slice(1).join('|');
    const state = () => sql("select coalesce(("+probe+")::text,'partial')");
    const old = migration.replace('if jsonb_array_length(keys)=0 then continue; end if;',
      "if coalesce(jsonb_array_length(keys),0) not between 1 and 2 then raise exception 'M4_LOOKUP_KEYS'; end if;");
    sql(old);
    expect(state()).toBe('false');
    expect(sql("begin; revoke execute on function m4_admit(jsonb,boolean) from openpulse_m4_admission; select coalesce(("+
      probe+")::text,'partial'); rollback;")).toBe('partial');
    const active = randomUUID(), key = hash(81), name = 'Fixture Initialword';
    const input = { members: [{ authorityKey:key, officialName:name, rosterName:name, party:'ANC' }],
      cabinet: [{ name, office:'minister', portfolio:'Police', personKey:key }],
      police: [{ personName:name, office:'Police', status:'substantive', personKey:key,
        effectiveDate:null, departureDate:null }], heads:[],
      cabinetCapturedOn:'2024-01-01', policeVerifiedOn:'2024-01-01', headsVerifiedOn:'2024-01-01' };
    sql("insert into entities(id,name,slug,type) values ('"+active+"','Fixture','lookup','person');"+
      "insert into entity_discovery_v2_registry values ('"+receipt+"','2024-01-01','2027-01-01',"+
      literal(input)+','+literal({['mp:'+key]:active})+');');
    const reader = { exportJson:(q:string) => JSON.parse(sql('begin read only; '+q+'; commit;')) };
    const timer = (q:string) => sql('set role openpulse_m4_admission; '+q);
    const pending = () => scheduledBatch(JSON.parse(timer('select m4_admit(null::jsonb,true)')));
    const applyTimer = (p:unknown) => JSON.parse(timer('select m4_admit('+literal(p)+',true)'));
    const seed = (jobs:unknown[][]) => sql("insert into articles(title,platform,published_at) select 'Test','rss',now() from generate_series(1,"+
      jobs.length+"); insert into entity_discovery_v2_mentions(job_id,registry_revision,extraction_version,resolver_version,payload,payload_bytes) "+
      "select job_id,'"+receipt+"','fixture','fixture',jsonb_build_object('entries',e,'sourceSha256','"+hash(8)+"'),1024 "+
      "from (select job_id,row_number() over(order by job_id) i from entity_discovery_v2_queue where state='pending') q "+
      "join jsonb_array_elements("+literal(jobs)+") with ordinality entries(e,i) using(i); "+
      "update entity_discovery_v2_queue set state='saved' where state='pending';");
    const entry = (surface:string) => [surface,0,2,null,[7],[0,4]];
    const quoted = entry("'distributors'");
    const batch = Array.from({length:100},(_,i)=>Array.from({length:i<56?11:10},(_,j)=>
      i===93 && j===6 ? quoted : entry('Unknown'+j)));
    seed(batch);
    const payload = pending();
    expect(payload.jobs[93]).toMatchObject({id:'94',unmatched:{7:[]}});
    expect(()=>applyTimer(payload)).toThrow(/M4_LOOKUP_KEYS/);
    sql(migration);
    expect(state()).toBe('true');
    sql(migration);
    expect(state()).toBe('true');
    for (const invalid of [undefined,null,{},[null],['bad'],[hash(1),hash(2),hash(3)]]) {
      const bad = structuredClone(payload);
      Object.assign(bad.jobs[93].unmatched,{7:invalid});
      expect(()=>sql('set role service_role; select m4_admit('+literal(bad)+')')).toThrow(/M4_LOOKUP_KEYS/);
      expect(()=>applyTimer(bad)).toThrow(/M4_LOOKUP_KEYS/);
    }
    expect(sql('select count(*) from entity_m4_seen')).toBe('0');
    expect(sql(admissionPlan(readAdmission(reader,'admit')).sql)).toBe('100');
    expect(sql("select unmatched,(select count(*) from entity_m4_unmatched where job=94) from entity_m4_seen where job=94")).toBe('t|9');
    seed(batch);
    expect(applyTimer(pending()).jobs).toBe(100);
    expect(sql('select count(*) from entity_m4_unmatched')).toBe('2110');
    seed([[quoted,entry(''),entry('  '),entry('‘two words’'),entry('\u0301'),entry('０'.repeat(13))],
      [entry('...'),entry("''"),entry('"quoted"'),entry('x'.repeat(20000))],
      [['x'.repeat(20000),0,1,active,[1],[0,4]]]]);
    expect(applyTimer(pending())).toEqual({jobs:3,groupsAdded:1,overflow:0});
    expect(sql('select unmatched from entity_m4_seen where job=201')).toBe('f');
    expect(sql('select count(*) from entity_m4_unmatched where job=201')).toBe('0');
    expect(sql('select count(*) from entity_m4_unmatched where job=202')).toBe('4');
    expect(applyTimer(pending()).jobs).toBe(0);
  });

  it('targets two of 500 saved jobs and retries an atomic timer batch with no M3 writes', async () => {
    db('create database targeted template postgres');
    const sql = (q: string) => db(q, 'targeted');
    sql(readFileSync('supabase/migrations/20261215200000_m4_review.sql', 'utf8'));
    const reader = { exportJson: (q: string) => JSON.parse(sql('begin read only; ' + q + '; commit;')) };
    const runner = (q: string) => sql('set role openpulse_m4_admission; ' + q);
    const plan = () => scheduledBatch(JSON.parse(runner('select public.m4_admit(null::jsonb,true)')));
    const apply = (payload: ReturnType<typeof plan>) => JSON.parse(runner(`select public.m4_admit(${literal(payload)},true)`));
    const active = randomUUID(), added = randomUUID(), key = hash(81), next = hash(82);
    const name = 'Fixture Initialword';
    const input = { members: [{ authorityKey: key, officialName: name, rosterName: name, party: 'ANC' }],
      cabinet: [{ name, office: 'minister', portfolio: 'Police', personKey: key }],
      police: [{ personName: name, office: 'Police', status: 'substantive', personKey: key,
        effectiveDate: null, departureDate: null }], heads: [],
      cabinetCapturedOn: '2024-01-01', policeVerifiedOn: '2024-01-01', headsVerifiedOn: '2024-01-01' };
    const ids = { ['mp:' + key]: active };
    sql(`insert into entities(id,name,slug,type) values ('${active}','Fixture one','first','person'),
      ('${added}','Fixture two','second','person');
      insert into entity_discovery_v2_registry values ('${receipt}','2024-01-01','2027-01-01',${literal(input)},${literal(ids)});`);
    const seedJobs = (n: number) => sql(`insert into articles(title,platform,published_at)
      select 'Fixture','rss',now() from generate_series(1,${n});
      insert into entity_discovery_v2_mentions(job_id,registry_revision,extraction_version,resolver_version,payload,payload_bytes)
      select job_id,'${receipt}','fixture','fixture',jsonb_build_object('entries',
        (select jsonb_agg(jsonb_build_array(case when i=1 and job_id in (2,499) then 'Newword'
          else 'Fixture'||job_id||' Token'||i end,0,2,null,'[7]'::jsonb,'[0,4]'::jsonb) order by i)
          from generate_series(1,8) i) || '[["Initialword",0,2,null,[3],[0,4]]]'::jsonb,
        'sourceSha256','${hash(84)}'),1024 from entity_discovery_v2_queue where state='pending';
      update entity_discovery_v2_queue set state='saved' where state='pending';`);
    const size = () => Number(sql("select pg_total_relation_size('entity_m4_unmatched')"));
    const before = size();
    seedJobs(499);
    const bad = plan();
    bad.jobs[49].choices['9'].ids = [randomUUID()];
    expect(() => apply(bad)).toThrow('M4_INVALID_CHOICES');
    expect(sql('select count(*) from entity_m4_seen')).toBe('0');
    expect(sql('select count(*) from entity_m4_groups')).toBe('0');
    seedJobs(1);
    expect(sql('select count(*) from entity_discovery_v2_mentions')).toBe('500');
    // Exercise the deployed driver and SQL bindings over a private Unix socket.
    sql('create role m4_test_login login noinherit; grant openpulse_m4_admission to m4_test_login');
    const connect = createRequire(join(process.cwd(), 'azure/scheduler/package.json'))('postgres');
    const local = connect({ host: socket, database: 'targeted', username: 'm4_test_login', ssl: false,
      max: 1, prepare: false, connect_timeout: 4 });
    try {
      expect(await runAdmissionTransaction(local)).toEqual({ jobs: 100, groupsAdded: 1, overflow: 0 });
    } finally {
      await local.end({ timeout: 2 });
    }
    for (let i = 0; i < 4; i++) expect(apply(plan()).jobs).toBe(100);
    expect(apply(plan())).toEqual({ jobs: 0, groupsAdded: 0, overflow: 0 });
    expect(sql('select occurrences from entity_m4_groups')).toBe('500');
    expect(founderDay(reader)).toMatch(/groups: 1.*today: 1.*\d{4}-\d{2}-\d{2}/u);
    const revised = { ...input, members: [...input.members, { authorityKey: next,
      officialName: 'Fixture Newword', rosterName: 'Fixture Newword', party: 'ANC' }] };
    sql(`insert into entity_discovery_v2_registry values ('${hash(83)}','2025-01-01','2027-01-01',
      ${literal(revised)},${literal({ ...ids, ['mp:' + next]: added })});`);
    const result = readAdmission(reader, 'recheck');
    expect(result.jobs.map(j => j.id)).toEqual(['2', '499']);
    expect(sql(admissionPlan(result).sql)).toBe('2');
    expect(readAdmission(reader, 'recheck').jobs).toHaveLength(0);
    seedJobs(500);
    for (let i = 0; i < 5; i++) expect(apply(plan()).jobs).toBe(100);
    const pairs = Number(sql('select count(*) from entity_m4_unmatched'));
    expect(pairs).toBe(15996);
    process.stdout.write('M4_INDEX ' + JSON.stringify({ jobs: 1000, pairs, bytes: size() - before }) + '\n');
    sql("update entity_m4_seen set expires_at=now()-interval '1 day' where job=1");
    expect(apply(plan()).jobs).toBe(0);
    expect(sql('select count(*) from entity_m4_unmatched where job=1')).toBe('0');
    expect(sql('select count(*) from entity_discovery_v2_mentions')).toBe('1000');
    for (const scheduled of [false, true]) {
      const admitOnce = () => scheduled ? apply(plan()).jobs : Number(sql(admissionPlan(readAdmission(reader, 'admit')).sql));
      const id = sql(`insert into articles(title,platform,published_at) values('Fixture','rss',now());
        update entity_discovery_v2_queue set state='parked',error_code='source_invalid'
        where state='pending' returning job_id;`);
      expect(admitOnce()).toBe(1);
      expect(sql(`select parked,expires_at is null from entity_m4_seen where job=${id}`)).toBe('t|t');
      sql(`update entity_discovery_v2_queue set state='pending',error_code=null where job_id=${id};
        insert into entity_discovery_v2_mentions(job_id,registry_revision,extraction_version,resolver_version,payload,payload_bytes)
          values(${id},'${hash(83)}','fixture','fixture',jsonb_build_object('entries',
            '[["Fixture",0,0,"${active}",[0],[0,4]],["Unlisted Token",0,2,null,[2],[4,7]]]'::jsonb,
            'sourceSha256','${hash(85)}'),1024);
        update entity_discovery_v2_queue set state='saved' where job_id=${id}`);
      expect(admitOnce()).toBe(1);
      expect(sql(`select parked,expires_at=m.saved_at+interval '180 days'
        from entity_m4_seen join entity_discovery_v2_mentions m on job=m.job_id where job=${id}`)).toBe('f|t');
      expect(sql(`select count(*) from entity_dependencies where dependent_kind='mention'
        and dependent_id='${id}:1:0'`)).toBe('1');
      expect(readAdmission(reader, 'admit').jobs).toHaveLength(0);
      expect(apply(plan()).jobs).toBe(0);
      expect(sql(`select count(*) from entity_m4_unmatched where job=${id}`)).toBe('2');
      sql(`update entity_m4_seen set expires_at=now() where job=${id}`);
      expect(apply(plan()).jobs).toBe(0);
      expect(sql(`select count(*) from entity_m4_unmatched where job=${id}`)).toBe('0');
    }
    expect(sql(`select count(*) from pg_class where relnamespace='public'::regnamespace
      and relkind in ('r','v') and has_table_privilege('openpulse_m4_admission',oid,'select,insert,update,delete')`)).toBe('0');
    expect(sql(`select count(*) from pg_proc where proname ~ '^m[345]_' and
      oid<>'public.m4_admit(jsonb,boolean)'::regprocedure
      and has_function_privilege('openpulse_m4_admission',oid,'execute')`)).toBe('0');
    expect(() => runner("select m4_admit('{}'::jsonb)")).toThrow(/permission denied/);
  }, 180000);

  it('restricts approval, service access and fixed search paths after repeat installation', () => {
    expect(service("select count(*) from pg_policies where tablename like 'entity_m4_%' and 'service_role'=any(roles)")).toBe('9');
    expect(() => service("insert into entity_publication_internal.m4_approvals values(repeat('a',64))")).toThrow(/permission denied/);
    expect(db(`select count(*) from pg_proc where proname like 'm4_%' and
      (has_function_privilege('anon',oid,'execute') or has_function_privilege('authenticated',oid,'execute')
      or has_function_privilege('openpulse_discovery_worker',oid,'execute')
      or not coalesce(proconfig @> array['search_path=""'],false))`)).toBe('0');
  });

  it('atomically separates two people across every dependency and produces a private weekly report', () => {
    const root = publishMember();
    const sources = seedGraph(root);
    const item = service(`select m4_enqueue(${literal({ origin: 'identity', candidates: [root],
      reason: 'Two different people share the source name', pointer: 'fixture register and testimony' })})`);
    const rows = JSON.parse(service(read('review')));
    expect(rows.map((r: { item: { origin: string } }) => r.item.origin).sort()).toEqual(['ambiguous','identity','parked']);
    output('queue.json', rows);
    output('sources.json', sources);
    output('review.md', reviewSheet(rows, sources));
    const deferred = prepare(rows[0].id, { action: 'defer' });
    expect(deferred.apply).toThrow('M4_APPROVAL_REQUIRED');
    deferred.pin();
    expect(deferred.apply()).toBe(deferred.digest);
    const stale = prepare(rows[0].id, { action: 'reject' });
    stale.pin();
    expect(stale.apply).toThrow('M4_STALE_DECISION');
    const resolved = prepare(rows[0].id, { action: 'reject', previous: deferred.digest, accuracy: 'correct' });
    resolved.pin();
    resolved.apply();

    const left = randomUUID(), right = randomUUID();
    const targets = [{ id: left, name: 'Parliament Example' }, { id: right, name: 'Witness Example' }];
    const plan: { kind: string; id: string }[] = JSON.parse(service(`set m4.person='${root}'; ` + read('plan')));
    expect(plan.map(c => c.kind)).toEqual(['authority_binding','evidence_connection','fact','matter_participant','mention','mention','summary']);
    const changes = plan.map(c => {
      const witness = c.kind === 'matter_participant' || (c.kind === 'mention' && c.id.endsWith(':1'));
      if (c.kind === 'summary') return { ...c, to: null, evidence: 'Invalidate the combined summary' };
      return { ...c, to: witness ? right : left, evidence: witness ? 'Testimony span 38-53' : 'Parliament span 0-15' };
    });
    const split = { person: root, action: 'split', targets, changes };
    const partial = prepare(item, { ...split, changes: changes.slice(1) });
    partial.pin();
    expect(partial.apply).toThrow('M4_INCOMPLETE_REEVALUATION');
    expect(db(`select count(*) from entities where id in ('${left}','${right}')`)).toBe('0');
    const complete = prepare(item, split);
    output('signed.json', complete.signed);
    output('test-public.pem', publicKey.export({ type: 'spki', format: 'pem' }));
    complete.pin();
    expect(complete.apply()).toBe(complete.digest);
    expect(complete.apply()).toBe(complete.digest);
    expect(db(`select active from entities where id='${root}'`)).toBe('f');
    expect(db(`select count(*) from entity_evidence_retractions where connection_id='${hash(9)}'`)).toBe('1');
    const after = JSON.parse(service(`select jsonb_agg(jsonb_build_object('kind',kind,'id',record_id,
      'to',new_person,'evidence',evidence) order by kind,record_id) from entity_m4_current`));
    expect(after).toEqual(changes);
    const effective = JSON.parse(service(`select jsonb_agg(jsonb_build_object('kind',kind,'id',record_id,'to',person)
      order by kind,record_id) from entity_m4_effective_owners where person in ('${left}','${right}','${root}')`));
    expect(effective).toEqual(changes.filter(c => c.to).map(({ kind, id, to }) => ({ kind, id, to })));
    expect(db("select count(*) from entity_reevaluation_queue where triggered_by_kind='m4' and resolved_at is null")).toBe('1');
    output('split.json', { root, targets, before: plan, after, effective, receipt: complete.digest });
    const at = new Date().toISOString();
    const week = JSON.parse(service("set m4.week='" + db("select (now() at time zone 'Africa/Johannesburg')::date - 6") + "'; " + read('week')));
    const telemetry = [{ at, tokenDaysLeft: 60, route: 'entityDiscoveryWorker' }];
    const report = weeklyReport(week, telemetry);
    expect(report).toContain('7 dependents');
    expect(report).toContain('1/1');
    output('week.json', week);
    output('telemetry.json', telemetry);
    output('weekly.md', report);
  });

  it('follows an accepted mention through a merge and full withdrawal, fencing stale writers', () => {
    const one = randomUUID(), two = randomUUID();
    db(`insert into entities(id,name,slug,type) values ('${one}','First Example','first-example','person'),
      ('${two}','Second Example','second-example','person')`);
    const pointer = 'fixture/accepted#0-5';
    const apply = (person: string, action: string, targets: { id: string }[] = []) => {
      const origin = action === 'accept' ? 'ambiguous' : 'identity';
      const item = service(`select m4_enqueue(${literal({ origin, pointer, reason: action, candidates: [person],
        ...(origin === 'ambiguous' ? { mention: 'fixture-span' } : {}) })})`);
      const changes = action === 'accept' ? [] : [{ kind: 'mention', id: 'fixture-span',
        to: targets[0]?.id ?? null, evidence: pointer }];
      const receipt = prepare(item, { person, action, targets, changes });
      receipt.pin();
      expect(receipt.apply()).toBe(receipt.digest);
    };
    const owner = () => service("select person from entity_m4_effective_owners where record_id='fixture-span'");
    apply(one, 'accept');
    expect(owner()).toBe(one);
    apply(one, 'merge', [{ id: two }]);
    expect(owner()).toBe(two);
    apply(two, 'retract');
    expect(owner()).toBe('');
    expect(() => db(`insert into entity_dependencies(dependent_kind,dependent_id,depends_on_kind,depends_on_id)
      values('mention','late','entity','${two}')`)).toThrow('M4_RETIRED_PERSON');
  });

  it('records guided founder choices through the same signed, pinned path', async () => {
    const person = randomUUID();
    db(`insert into entities(id,name,slug,type) values ('${person}','Guided Example','guided-example','person')`);
    const enqueue = (pointer: string) => service(`select m4_enqueue(${literal({ origin: 'ambiguous', pointer,
      reason: 'guided', candidates: [person], mention: pointer })})`);
    const mine = [enqueue('guided/accept#0-6'), enqueue('guided/defer#0-6')];
    const local = {
      exportJson: (sql: string) => {
        const out = db('begin isolation level repeatable read read only;\n' + statement(sql) + '\ncommit;');
        const value = JSON.parse(out.split('\n').filter(Boolean).at(-1) ?? 'null');
        return Array.isArray(value) && value[0]?.item ? value.filter((r: { id: string }) => mine.includes(r.id)) : value;
      },
      write: (sql: string) => db(sql).split('\n').filter(Boolean).at(-1) ?? '',
    };
    const answers = ['1', 'y', 'Name and office match the passage', 'yes', 'd', 'Need the hearing transcript', 'yes'];
    const said: string[] = [];
    const io = { ask: async () => answers.shift() ?? 'q', say: (...l: string[]) => { said.push(...l); } };
    const receipts = mkdtempSync(join(tmpdir(), 'm4-guided-'));
    const count = await guidedReview(local, io, { privateKey, publicKey },
      { queue: read('review'), sources: "select '[]'::jsonb" }, receipts);
    expect(count).toBe(2);
    expect(answers).toEqual([]);
    expect(said.some(l => l.includes('Guided Example'))).toBe(true);
    expect(service(`select depends_on_id from entity_dependencies where dependent_kind='mention'
      and dependent_id='guided/accept#0-6'`)).toBe(person);
    expect(db(`select count(*) from entity_m4_queue where id='${mine[0]}' and closed_at is not null`)).toBe('1');
    expect(db(`select count(*) from entity_m4_queue where id='${mine[1]}' and closed_at is null
      and last_receipt is not null`)).toBe('1');
    expect(db(`select action||':'||(envelope->'decision'->>'accuracy') from entity_m4_decisions d
      join entity_m4_queue q on q.id=d.item_id where q.id='${mine[0]}'`)).toBe('accept:correct');
    const files = listDir(receipts);
    expect(files).toHaveLength(2);
    // The recorded envelope replays to the same digest and nothing else changes.
    const signed = JSON.parse(readFileSync(join(receipts, files[0]), 'utf8'));
    const digest = files[0].replace('.json', '');
    expect(db(recordSql(signed, digest)).split('\n').filter(Boolean).at(-1)).toBe(digest);
    // A forged envelope is never pinned: its signature fails before any SQL is built.
    expect(() => verifyDecision({ ...signed, decision: { ...signed.decision, note: 'changed' } }, publicKey)).toThrow();
  });
});
