import { execFileSync, spawnSync } from 'node:child_process';
import { recordSql } from '../scripts/m4-founder';
import { reviewSheet, signDecision, verifyDecision } from '../scripts/m4-review';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execute, sweep } from '../scripts/m5-backfill';
import { inventory } from '../scripts/m5-inventory';
import { hash } from '../lib/entities/m5-backfill';

const container = 'm5-local-' + randomUUID();
const docker = ['--host', 'unix:///var/run/docker.sock'];
const m3 = 'supabase/migrations/20261209100000_m3_discovery_worker.sql';
const literal = (value: unknown) => "'" + JSON.stringify(value).replaceAll("'", "''") + "'::jsonb";
function command(...args: string[]) {
  execFileSync('/usr/bin/docker', [...docker, ...args], { stdio: 'pipe' });
}
function db(input: string, database = 'postgres') {
  const r = spawnSync('/usr/bin/docker', [...docker, 'exec', '-i', container, 'psql', '-d', database, '-XqAt', '-U', 'postgres',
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
      alter table articles alter column created_at set default '2025-01-01';
      create table official_document_versions(source_key text,native_id text,raw_sha256 text,metadata_sha256 text,
        download_reference text,parser_version text,extraction_status text,pages jsonb,metadata jsonb,collected_at timestamptz default '2025-01-01');`);
    apply(m3);

    const probes = execFileSync('/bin/bash', ['scripts/entities/rehearsal-migrate.sh', 'probes'], { encoding: 'utf8' })
      .trim().split('\n').slice(0,3).map(line => [line.slice(0, line.indexOf('|')), line.slice(line.indexOf('|') + 1)]);
    expect(probes).toHaveLength(3);
    const partial = [
      'alter table entity_m2_fact_versions drop constraint entity_m2_fact_versions_kind_check',
      'revoke execute on function public.m4_admit(jsonb,boolean) from openpulse_m4_admission',
      'revoke execute on function public.m5_stage(jsonb) from openpulse_m5_backfill',
    ];
    for (const [i, [name, probe]] of probes.entries()) {
      const check = `select coalesce((${probe})::text,'partial');`;
      expect(db(check)).toBe('false');
      if (name.endsWith('_m5_backfill.sql')) {
        // Simulate the prior six-column projection before the in-place upgrade.
        const migration = readFileSync('supabase/migrations/' + name,'utf8');
        const start = migration.indexOf(',digest,\n  (day - date');
        const end = migration.indexOf('\nfrom (',start);
        expect(start).toBeGreaterThan(0);
        db(migration.slice(0,start) + ',digest' + migration.slice(end));
        expect(db(check)).toBe('false');
        expect(db(`begin; ${partial[i]}; ${check} rollback;`)).toBe('partial');
        db(migration);
        expect(db(check)).toBe('true');
      }
      apply('supabase/migrations/' + name);
      expect(db(check)).toBe('true');
      expect(db(`begin; ${partial[i]}; ${check} rollback;`)).toBe('partial');
    }
    // Repeat planning must find no pending files, even after later migrations.
    for (const [, probe] of probes) expect(db(`select (${probe})::text`)).toBe('true');
  }, 180_000);
  afterAll(() => command('rm', '-f', container), 30_000);

  it('rolls back rehearsal checks and rejects widened grants', () => {
    const block = readFileSync('scripts/entities/rehearsal-checks.sql', 'utf8')
      .split('-- BEGIN M45 checks.')[1].split('-- END M45 checks')[0];
    const check = (grant = '') => db(`begin; set local openpulse.check_m45='on'; ${grant}
      -- BEGIN M45 checks.${block}
      rollback;`);
    expect(check()).toBe('');
    for (const grant of [
      'grant select on entity_m5_records to authenticated;',
      'grant update on entity_m4_seen to service_role;',
      'grant execute on function m4_decide(jsonb) to openpulse_m4_admission;',
      'grant execute on function m5_stage(jsonb) to service_role;',
      'alter table entity_m4_groups disable row level security;',
    ]) expect(() => check(grant)).toThrow('CHECK_FAIL');
    expect(check()).toBe('');
  });

  it.each([0, 1, 3, 10])('measures indexed storage at %i spans per record', { timeout: 180000 }, density => {
    const database = 'measure' + density;
    db('create database ' + database + ' template postgres');
    const sql = (query: string) => db(query, database);
    const person = randomUUID();
    const key = hash('member'), day = '2024-01-01', name = 'Test Person';
    const input = { members: [{ authorityKey: key, officialName: name, rosterName: name, party: 'ANC' }],
      cabinet: [{ name, office: 'minister', portfolio: 'Police', personKey: key }],
      police: [{ personName: name, office: 'Police', status: 'substantive', personKey: key,
        effectiveDate: null, departureDate: null }], heads: [],
      cabinetCapturedOn: day, policeVerifiedOn: day, headsVerifiedOn: day };
    sql(`insert into entities(id,name,slug,type) values ('${person}','Test Person','test-person','person');
      insert into entity_discovery_v2_registry values ('${hash('published')}','2024-01-01','2026-12-31',
        ${literal(input)},${literal({ ['mp:' + key]: person })});
      insert into articles(title,platform,published_at)
        select 'A report on services. '||repeat(case when i%2=0 then 'Minister of Police Test Person spoke. '
          else 'Test Person spoke. ' end,${density}),'rss','2025-02-01' from generate_series(1,64) i;
      insert into official_document_versions select 'x','doc-'||i,'a','b','local','v1','ready_for_review',
        jsonb_build_array(jsonb_build_object('text','A report on services. '||repeat(case when i%2=0
          then 'Minister of Police Test Person spoke. ' else 'Test Person spoke. ' end,${density}))),
        '{"publication_date":"2024-05-01"}' from generate_series(1,64) i;`);
    const sizes = (): Record<string, number> => JSON.parse(sql(`select json_object_agg(relname,pg_total_relation_size(oid))
      from pg_class where relnamespace='public'::regnamespace and relname in
      ('entity_m4_groups','entity_m5_totals','entity_m5_freezes','entity_m5_records','entity_m5_cursor','entity_m5_candidates','entity_dependencies','entity_m4_queue')`));
    const before = sizes();
    let replay = '';
    const client = { exportJson: (q: string) => JSON.parse(sql('begin read only; ' + q + '; commit;')),
      write: (q: string) => { replay = q; return sql(q); } };
    const seed = hash('storage');
    const plan = execute(client, seed, 'stage');
    const { scanned, complete, bytes: charged, skipped } = sweep(client, seed, plan.run, plan.batchHash);
    expect(complete).toBe(true);
    expect(scanned).toBe(128);
    expect(skipped).toBe(density ? 0 : 128);
    expect(charged).toBe(98304 + 4 + 64 * 192 + (density ? 128 * (1152 + density * 3584) : 0));
    expect(sql("select entity_publication_internal.m5_used('-infinity')")).toBe(String(charged));
    const after = sizes();
    const delta = Object.fromEntries(Object.keys(after).map(k => [k, after[k] - before[k]]));
    const total = Object.values(delta).reduce((a, b) => a + b, 0);
    process.stdout.write('M5_STORAGE ' + JSON.stringify({ density, scanned, delta, total, perRecord: total / scanned,
      perSpan: density ? total / scanned / density : null }) + '\n');
    expect(total).toBeLessThanOrEqual(charged);
    expect(sql('select count(*) from entity_m5_records')).toBe(density ? '128' : '0');
    expect(sql('select count(*) from entity_m5_candidates')).toBe(String(128 * density));
    expect(sql('select count(*) from entity_m4_queue')).toBe('0');
    expect(sql(replay)).toBe('0');
    expect(sql('select scanned from entity_m5_cursor')).toBe('128');
    expect(execute(client, seed, 'stage', plan.run)).toMatchObject({ complete: true, written: 0 });
    const stageReplay = replay;
    if (density) {
      const sampled = execute(client, seed, 'sample', plan.run);
      const end = sizes();
      const bytes = Object.keys(after).reduce((sum, k) => sum + end[k] - after[k], 0);
      process.stdout.write('M5_SAMPLE ' + JSON.stringify({ density, bytes, count: sampled.written, each: bytes / sampled.written }) + '\n');
    }
    sql("update articles set title='Edited report' where id=(select id from articles limit 1)");
    expect(sql(stageReplay)).toBe('0');
    if (density) expect(() => sql(replay)).toThrow(/M5_INCOMPLETE_OR_STALE/);
    expect(execute(client, seed, 'sample', plan.run)).toMatchObject({ held: { changed: 1 }, status: 'RECHECK_REQUIRED' });
  });

  it('freezes arrivals, holds individual sources, measures cost and rechecks owners', { timeout: 180000 }, () => {
    db('create database mixed template postgres');
    const sql = (q: string) => db(q, 'mixed');
    const person = randomUUID(), key = hash('member'), name = 'Test Person', day = '2024-01-01';
    const input = { members: [{ authorityKey: key, officialName: name, rosterName: name, party: 'ANC' }],
      cabinet: [{ name, office: 'minister', portfolio: 'Police', personKey: key }],
      police: [{ personName: name, office: 'Police', status: 'substantive', personKey: key,
        effectiveDate: null, departureDate: null }], heads: [],
      cabinetCapturedOn: day, policeVerifiedOn: day, headsVerifiedOn: day };
    sql(`insert into entities(id,name,slug,type) values ('${person}','Test Person','test-person','person');
      insert into entity_discovery_v2_registry values ('${hash('original')}','2024-01-01','2026-12-31',
        ${literal(input)},${literal({ ['mp:' + key]: person })});
      insert into articles(id,title,platform,published_at)
      select (lpad(to_hex(i),8,'0')||'-abcd-abcd-abcd-aaaaaaaaaaaa')::uuid,
        case when i<=256 or i=257 or i=512 then '  ' when i=384 then repeat('x',65537)
        when i=385 then repeat('0',13) when i in (258,515) then 'Minister of Police Test Person spoke.'
        else 'Local report.' end,'rss','2025-03-01' from generate_series(1,515) i;`);
    let replay = '';
    const client = { exportJson: (q: string) => JSON.parse(sql('begin read only; ' + q + '; commit;')),
      write: (q: string) => { replay = q; return sql(q); } };
    const summary = () => sql(`select jsonb_object_agg(relname,n_tup_ins+n_tup_upd+n_tup_del)
      from pg_stat_user_tables`);
    const before = summary();
    const dir = mkdtempSync('.m5-inventory-');
    const checkpoint = dir + '/progress';
    let calls = 0;
    const interrupt = { exportJson: (q: string) => {
      if (++calls === 3) throw Error('INTERRUPTED');
      return client.exportJson(q);
    } };
    expect(() => inventory(interrupt, checkpoint)).toThrow('INTERRUPTED');
    expect(JSON.parse(readFileSync(checkpoint, 'utf8')).data.scanned).toBe(128);
    const report = inventory(client, checkpoint);
    expect(report).toEqual(inventory(client));
    rmSync(dir, { recursive: true });
    expect(report).toMatchObject({ scanned: 515, held: { blank: 258, digits: 1, oversized: 1 },
      spansPerRecord: { p50: 0, p95: 0, max: 1 }, projectedDays: 1 });
    expect(summary()).toBe(before);
    const seed = hash('mixed');
    const plan = execute(client, seed, 'stage');
    sql(`insert into articles(title,platform,published_at,created_at) values ('Late','rss','2026-12-14','2026-12-14 22:00:00+00');
      insert into official_document_versions values ('x','late','a','b','local','v1','ready_for_review',
        '[{"text":"Late page"}]','{"publication_date":"2024-05-01"}','2026-12-14 22:00:00+00');`);
    expect(execute(client, seed, 'stage').run).toBe(plan.run);
    const size = () => Number(sql("select pg_total_relation_size('entity_m5_held')+pg_total_relation_size('entity_m5_daily')"));
    const baseline = size();
    expect(execute(client, seed, 'stage', plan.run)).toMatchObject({ written: 256, held: { blank: 256 } });
    const delta = size() - baseline;
    process.stdout.write('M5_HELD ' + JSON.stringify({ delta, perRecord: delta / 256 }) + '\n');
    expect(delta).toBeLessThanOrEqual(768 * 256);
    expect(sql(replay)).toBe('0');
    sql(`insert into entity_discovery_v2_registry select '${hash('next')}','2025-01-01',police_review_until,input,canonical_ids
      from entity_discovery_v2_registry;
      update articles set title='Edited' where id::text like '00000201-%';
      delete from articles where id::text like '00000202-%';`);
    const corrupt = (field: string, replacement: string) => ({ ...client, write: (q: string) => {
      const bad = q.replace(/decode\('([a-f0-9]+)'/u, (_, encoded) => {
        const value = JSON.parse(Buffer.from(encoded, 'hex').toString());
        value.records[field === 'hold' ? 0 : 1][field] = replacement;
        return "decode('" + Buffer.from(JSON.stringify(value)).toString('hex') + "'";
      });
      return sql(bad);
    } });
    expect(() => execute(corrupt('hold', 'unexpected'), seed, 'stage', plan.run)).toThrow('M5_SOURCE_DRIFT');
    expect(() => execute(corrupt('digest', hash('wrong')), seed, 'stage', plan.run)).toThrow('M5_SOURCE_DRIFT');
    expect(execute(client, seed, 'stage', plan.run)).toMatchObject({ written: 256,
      held: { blank: 258, oversized: 1, digits: 1 } });
    expect(execute(client, seed, 'stage', plan.run)).toMatchObject({ written: 3, held: { changed: 1, deleted: 1 } });
    expect(sql('select distinct revision from entity_m5_records')).toBe(hash('original'));
    expect(sql('select count(*) from entity_m5_candidates')).toBe('2');
    expect(execute(client, seed, 'sample', undefined, 1048576, undefined, ['NAME_OR_ALIAS_EXACT']))
      .toMatchObject({ population: 0, written: 0 });
    sql(`update entities set active=false where id='${person}'`);
    expect(execute(client, seed, 'sample', plan.run)).toMatchObject({ written: 2, status: 'RECHECK_REQUIRED' });
    expect(sql("select count(*) from entity_m4_queue where item->>'reason'='M5_RETIRED_TARGET'")).toBe('1');
    expect(execute(client, seed, 'sample', plan.run)).toMatchObject({ population: 0, written: 0,
      held: { blank: 258, digits: 1, oversized: 1, changed: 1, deleted: 1 } });

    // M3 still saves and parks normally while M5 has charges.
    const token = randomUUID();
    const result = db(`update entity_discovery_v2_queue set lease_token='${token}',lease_until=now()+interval '1 hour'
      where job_id in (select job_id from entity_discovery_v2_queue order by job_id limit 2);
      select m3_discovery_finish('${token}','${hash('next')}',jsonb_agg(
        case when seq=1 then jsonb_build_object('jobId',job_id,'error','source_invalid')
        else jsonb_build_object('jobId',job_id,'payload',jsonb_build_object(
          'v',1,'source',source,'recordId',record_id,'sourceSha256','${hash('fixture')}',
          'extraction','entity-extraction-v2.3+entity-resolver-v2.0','entries','[["fixture",0,2,"",[],[0,1,2,3,4,5]],["fixture",0,3,"",[],[6,7,8,9]],["fixture",0,1,"",[],[10,11]]]'::jsonb,
          'dropped','{}'::jsonb)) end))
      from (select *,row_number() over(order by job_id) seq from entity_discovery_v2_queue
        where lease_token='${token}') jobs`, 'mixed');
    expect(JSON.parse(result)).toEqual({ saved: 1, parked: 1, budgetReached: false });
    // Admission is asynchronous. No M4 work runs inside the M3 transaction.
    expect(sql("select count(*) from entity_m4_queue where item->>'reason'<>'M5_RETIRED_TARGET'")).toBe('0');
    expect(sql("select count(*) from entity_discovery_v2_queue where state in ('saved','parked')")).toBe('2');
  });

  it('resumes past metadata writes but refuses changed inputs or a damaged checkpoint', () => {
    db('create database pins template postgres');
    const sql = (q: string) => db(q,'pins');
    const key = hash('pin'), name = 'Fixture Member', day = '2024-01-01';
    const input = { members:[{ authorityKey:key, officialName:name, rosterName:name, party:'ANC' }],
      cabinet:[{ name, office:'minister', portfolio:'Police', personKey:key }],
      police:[{ personName:name, office:'Police', status:'substantive', personKey:key,
        effectiveDate:null, departureDate:null }], heads:[],
      cabinetCapturedOn:day, policeVerifiedOn:day, headsVerifiedOn:day };
    sql(readFileSync('supabase/migrations/20261217220000_article_length_tier.sql','utf8'));
    sql(`alter table articles add column updated_at timestamptz;
      insert into entity_discovery_v2_registry values ('${hash('pin-registry')}','2024-01-01','2026-12-31',
        ${literal(input)},${literal({ ['mp:'+key]:randomUUID() })});
      insert into articles(title,content,platform,published_at)
        select 'Report','body','rss','2025-03-01' from generate_series(1,129);
      insert into official_document_versions values ('x','page','a','b','local','v1','ready_for_review',
        '[{"text":"Initial page"},{}]','{"publication_date":"2025-01-01"}','2025-01-01');`);
    const client = { exportJson: (q: string) => JSON.parse(sql('begin read only; ' + q + '; commit;')) };
    const dir = mkdtempSync('.m5-pin-');
    const checkpoint = dir + '/progress';
    const first = '(select id from articles order by id limit 1)';
    try {
      let calls = 0;
      expect(() => inventory({exportJson: q => {
        if (++calls === 3) throw Error('INTERRUPTED');
        return client.exportJson(q);
      }},checkpoint)).toThrow('INTERRUPTED');
      expect(JSON.parse(readFileSync(checkpoint,'utf8')).data.scanned).toBe(128);
      sql("update articles set length_tier='medium' where id="+first);
      const remaining = inventory(client,checkpoint);
      expect(remaining.scanned).toBe(131);
      sql('update articles set updated_at=now()');
      expect(inventory(client,checkpoint)).toEqual(remaining);
      const good = readFileSync(checkpoint,'utf8');
      writeFileSync(checkpoint,JSON.stringify({...JSON.parse(good),checksum:hash('corrupt')}));
      expect(()=>inventory(client,checkpoint)).toThrow('STALE_CHECKPOINT');
      writeFileSync(checkpoint,good);
      for (const [edit,restore] of [
        ["content='edited'","content='body'"],["title='Edited'","title='Report'"],
        ["published_at='2025-04-01'","published_at='2025-03-01'"],
        ["title=E'Report\\n\\nbody',content=null","title='Report',content='body'"],
      ]) {
        sql('update articles set '+edit+' where id='+first);
        expect(()=>inventory(client,checkpoint)).toThrow('STALE_CHECKPOINT');
        sql('update articles set '+restore+' where id='+first);
        expect(inventory(client,checkpoint)).toEqual(remaining);
      }
      sql(`update official_document_versions set pages='[{"text":"Edited page"},{}]'`);
      expect(()=>inventory(client,checkpoint)).toThrow('STALE_CHECKPOINT');
      sql(`update official_document_versions set pages='[{"text":"Initial page"},{}]'`);
      expect(inventory(client,checkpoint)).toEqual(remaining);
      sql("insert into articles(title,platform,published_at) values ('Added','rss','2025-05-01')");
      expect(()=>inventory(client,checkpoint)).toThrow('STALE_CHECKPOINT');
    } finally { rmSync(dir,{recursive:true}); }
  });

  it('bounds roster construction and recheck at inventory scale', { timeout: 420000 }, () => {
    db('create database roster template postgres');
    const sql = (q: string) => db("set statement_timeout='60s'; " + q, 'roster');
    sql(`insert into entity_discovery_v2_registry values ('${hash('scale')}','2024-01-01','2026-12-31','{}','{}');
      insert into articles(title,platform,published_at)
        select case when i=1 then 'court fixture case REF/7' when i%5<3 then 'Alphatest Fixtureaa spoke. Fixtureaa spoke. Otherword spoke. Unknownword Otherword spoke.'
          else 'local report' end,'rss','2024-01-01' from generate_series(1,134474) i;
      insert into official_document_versions
        select 'x',i::text,'a','b','local','v1','ready_for_review','[{"text":"Report"}]',
          '{"publication_date":"2025-01-01"}','2025-01-01' from generate_series(1,3801) i;`);
    const size = () => Number(sql("select pg_total_relation_size('entity_m5_freezes')"));
    const before = size();
    const start = Date.now();
    sql(`insert into entity_m5_freezes select f.seed,f.run,f.snapshot_hash,f.revision,f.anchors,
      f.articles,f.docs,f.days,f.stamps,f.charge,now() from entity_publication_internal.m5_snapshot('${hash('scale')}') f`);
    const bytes = size() - before;
    const reserved = Number(sql('select charge from entity_m5_freezes'));
    expect(bytes).toBeLessThan(reserved);
    expect(reserved).toBeLessThan(6291456);
    expect(sql(`select count(*) from entity_m5_freezes f cross join lateral
      entity_publication_internal.m5_lookup(f,1,cardinality(f.days)) s where drift is null`)).toBe('138275');
    process.stdout.write('M5_ROSTER ' + JSON.stringify({ bytes, reserved, elapsedMs: Date.now() - start }) + '\n');
    const members = Array.from({ length: 441 }, (_, i) => {
      const label = 'Alphatest Fixture' + String.fromCharCode(97 + Math.floor(i / 26), 97 + i % 26);
      return { authorityKey: hash('bench' + i), officialName: label, rosterName: label, party: 'ANC' };
    });
    const ids = Object.fromEntries(members.map(m => ['mp:' + m.authorityKey, randomUUID()]));
    const input = { members, cabinet: members.slice(0, 66).map((m, i) => ({
      name: m.officialName, office: 'minister', portfolio: i ? 'Portfolio ' + i : 'Police', personKey: m.authorityKey })),
      police: [{ personName: members[0].officialName, office: 'Police', status: 'substantive',
        personKey: members[0].authorityKey, effectiveDate: null, departureDate: null }], heads: [],
      cabinetCapturedOn: '2024-01-01', policeVerifiedOn: '2024-01-01', headsVerifiedOn: '2024-01-01' };
    sql(`insert into entity_discovery_v2_registry values ('${hash('bench')}','2025-01-01','2026-12-31',
        ${literal(input)},${literal(ids)});
      insert into entities(id,name,slug,type) values ('${randomUUID()}','Synthetic inquiry','synthetic','matter');
      insert into entity_matter_anchors(entity_id,issuing_authority,jurisdiction,record_type,reference,
        normalized_reference,source_identity,source_record_id,source_sha256)
        select id,'court','fixture','case','REF/7','REF-7','articles',(select id::text from articles where title='court fixture case REF/7'),
          '${hash('court fixture case REF/7')}' from entities where slug='synthetic';`);
    // Exercise digest reads with short, medium and long synthetic article bodies.
    sql(`update articles set content=repeat('local ',case when get_byte(uuid_send(id),0)<136 then 30
      when get_byte(uuid_send(id),0)<241 then 300 else 800 end);
      update official_document_versions set pages=jsonb_build_array(jsonb_build_object('text',repeat('page ',400)))`);
    const timings: number[] = [];
    const started = Date.now();
    const report = inventory({ exportJson: q => {
      const t = Date.now();
      const value = JSON.parse(sql('begin read only; ' + q + '; commit;'));
      if (Array.isArray(value?.keys)) {
        timings.push(Date.now()-t);
        expect(value.keys).toHaveLength(138275);
      }
      return value;
    } },
      undefined, { n: 4000, seed: hash('draw') });
    const elapsedMs = Date.now() - started;
    expect(timings).toHaveLength(2);
    expect(Math.max(...timings)).toBeLessThan(60000);
    process.stdout.write('M5_HEADER_MS '+timings.join(' ')+'\n');
    expect(report.scanned).toBe(4000);
    expect(report.links.NAME_OR_ALIAS_EXACT).toBeGreaterThan(385);
    expect(elapsedMs).toBeLessThan(300000);
    process.stdout.write('M5_DRAW ' + JSON.stringify({ elapsedMs, ...report }) + '\n');

  });

  it('counts ten thousand unknowns, bounds real choices and replays safely', { timeout: 180000 }, () => {
    db('create database choices template postgres');
    const sql = (q: string) => db(q, 'choices');
    const suffix = (n: number) => String.fromCharCode(97 + Math.floor(n / 676), 97 + Math.floor(n / 26) % 26, 97 + n % 26);
    const members = Array.from({ length: 201 }, (_, i) => {
      const label = 'Alphatest Fixture' + suffix(i);
      return { authorityKey: hash('key' + i), officialName: label, rosterName: label, party: 'ANC' };
    });
    const ids = Object.fromEntries(members.map(m => ['mp:' + m.authorityKey, randomUUID()]));
    const { officialName: name, authorityKey: personKey } = members[0];
    const input = { members, cabinet: [{ name, office: 'minister', portfolio: 'Police', personKey }],
      police: [{ personName: name, office: 'Police', status: 'substantive', personKey,
        effectiveDate: null, departureDate: null }], heads: [],
      cabinetCapturedOn: '2024-01-01', policeVerifiedOn: '2024-01-01', headsVerifiedOn: '2024-01-01' };
    const unknowns = Array.from({ length: 100 }, (_, i) => Array.from({ length: 100 },
      (_, j) => 'Unregistered' + suffix(i * 100 + j) + ' Otherword spoke.').join(' '));
    const choices = [...members.slice(1).map((_, i) => 'Fixture' + suffix(i + 1) + ' spoke.'),
      ...Array<string>(56).fill('local report'), ...Array<string>(10).fill('Fixtureaaa spoke.')];
    const rows = [...unknowns, ...Array<string>(156).fill('local report'), ...choices];
    sql(`insert into entities(id,name,slug,type) select value,key,key,'person' from
      jsonb_each_text(${literal(ids)}) t(key,v) cross join lateral (select v::uuid as value) a;
      insert into entity_discovery_v2_registry values ('${hash('choices')}','2024-01-01','2026-12-31',
        ${literal(input)},${literal(ids)});
      insert into articles(id,title,platform,published_at)
        select (lpad(to_hex(i),8,'0')||'-abcd-abcd-abcd-aaaaaaaaaaaa')::uuid,body,'rss','2025-03-01'
        from jsonb_array_elements_text(${literal(rows)}) with ordinality t(body,i);`);
    let replay = '';
    const client = { exportJson: (q: string) => JSON.parse(sql('begin read only; ' + q + '; commit;')),
      write: (q: string) => { replay = q; return sql(q); } };
    const seed = hash('choices');
    const plan = execute(client, seed, 'stage');
    expect(execute(client, seed, 'stage', plan.run)).toMatchObject({ written: 256, candidates: 0, review: 0 });
    expect(sql("select occurrences from entity_m5_totals where category='ignored' and reason='FULL_NAME_NOT_KNOWN'")).toBe('10000');
    expect(sql('select count(*) from entity_m4_queue')).toBe('0');
    const size = () => Number(sql(`select sum(pg_total_relation_size(oid)) from pg_class where relname in
      ('entity_m4_groups','entity_m4_queue','entity_m5_totals')`));
    const baseline = size();
    const frozen = sql('select ranking from entity_m5_freezes');
    const ranked: [string, number][] = JSON.parse(frozen);
    expect(ranked).toHaveLength(150);
    expect(ranked[0][1]).toBe(10);
    const ties = ranked.slice(1).map(([key]) => key);
    expect(ties).toEqual([...ties].sort());
    expect(execute(client, seed, 'stage', plan.run).written).toBe(256);
    expect(sql('select count(*) from entity_m4_groups')).toBe('149');
    expect(sql(replay)).toBe('0');
    expect(execute(client, seed, 'stage', plan.run).written).toBe(10);
    expect(sql('select ranking from entity_m5_freezes')).toBe(frozen);
    expect(sql('select fingerprint from entity_m4_groups where occurrences=10')).toBe(ranked[0][0]);
    expect(sql(replay)).toBe('0');
    expect(sql('select count(*) from entity_m5_records')).toBe('0');
    expect(sql('select count(*) from entity_m5_candidates')).toBe('0');
    expect(sql('select count(*) from entity_m4_queue where closed_at is null')).toBe('150');
    expect(sql('select sum(occurrences),max(occurrences),max(jsonb_array_length(examples)) from entity_m4_groups')).toBe('159|10|5');
    expect(sql("select occurrences from entity_m5_totals where category='overflow'")).toBe('51');
    expect(sql("select occurrences from entity_m5_totals where category='review'")).toBe('210');
    const bytes = size() - baseline;
    expect(bytes).toBeLessThan(150 * 4096);
    process.stdout.write('M5_GROUPS ' + JSON.stringify({ bytes, each: bytes / 150 }) + '\n');
    expect(sql('select entity_publication_internal.m4_room(false)')).toBe('50');
    const id = Object.values(ids)[0];
    sql(`do $$ begin for i in 1..51 loop
      perform entity_publication_internal.m4_group(encode(sha256(convert_to('live'||i,'UTF8')),'hex'),
        'UNRESOLVED',jsonb_build_array('${id}'),jsonb_build_array(jsonb_build_object(
        'pointer','articles/fixture#0-1','digest','${hash('fixture')}')),1,false,'Fixture');
      end loop; end $$;`);
    expect(sql("select count(*) from entity_m4_groups where not historical")).toBe('50');
    expect(sql("select sum(occurrences) from entity_m4_overflow")).toBe('1');
    expect(sql('select entity_publication_internal.m4_room(false)')).toBe('0');
    const report = inventory(client);
    expect(report).toMatchObject({ warnings: { groupsOverCap: 51 }, projectedGroups: 201, ignored: { FULL_NAME_NOT_KNOWN: 10000 },
      groupedReview: { 'SURNAME_ONLY/NO_DISTINGUISHING_CONTEXT': 201 } });
  });

  it('uses only the service interface and stages people, matters and M4 items once', () => {
    expect(() => db("set role anon; select m5_page('x','x')")).toThrow(/permission denied/);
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
      insert into entity_discovery_v2_registry values ('${hash('published')}','2024-01-01','2026-12-31',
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
    expect(() => db('select entity_publication_internal.m5_charge(6291457)')).toThrow(/M5_STORAGE_STOP/);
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
    expect(db("select count(*) from entity_m4_queue where item->>'origin'='ambiguous'")).toBe('0');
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
    expect(execute(client, seed, 'sample')).toMatchObject({ precision: 1, interval95: [1, 1], status: 'INCOMPLETE' });
    // Synthetic live counters leave exactly the bytes already charged by M5.
    const token = randomUUID();
    db(`insert into entity_discovery_v2_mentions(job_id,registry_revision,extraction_version,resolver_version,payload,payload_bytes)
        select job_id,'${hash('published')}','fixture','fixture','{}',
          8388608-entity_publication_internal.m5_used('-infinity')
        from entity_discovery_v2_queue order by job_id limit 1;
      update entity_discovery_v2_queue set lease_token='${token}', lease_until=now()+interval '1 hour'
        where job_id=(select max(job_id) from entity_discovery_v2_queue);`);
    expect(() => db('select entity_publication_internal.m5_charge(1)')).toThrow(/M5_STORAGE_STOP/);
    expect(db(`select m3_discovery_finish('${token}','${hash('published')}',
      jsonb_build_array(jsonb_build_object('jobId',job_id,'payload',jsonb_build_object(
        'v',1,'source',source,'recordId',record_id,'sourceSha256','${hash('source')}',
        'extraction','entity-extraction-v2.3+entity-resolver-v2.0','entries','[]'::jsonb,'dropped','{}'::jsonb))))
      ->>'budgetReached' from entity_discovery_v2_queue where lease_token='${token}'`)).toBe('true');
    expect(db("select count(*) from entity_discovery_v2_queue where state='pending' and available_at>now()")).toBe('1');
    db(`update articles set title='Changed' where id='${article}'`);
    expect(execute(client, seed, 'stage', plan.run)).toMatchObject({ complete: true });
  });
});
