import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
const container = 'm6-local-' + randomUUID();
const docker = ['--host', 'unix:///var/run/docker.sock'];
const m3 = 'supabase/migrations/20261209100000_m3_discovery_worker.sql';
function command(...args: string[]) {
  execFileSync('/usr/bin/docker', [...docker, ...args], { stdio: 'pipe' });
}
function db(input: string, database = 'postgres') {
  const r = spawnSync('/usr/bin/docker', [...docker, 'exec', '-i', container, 'psql', '-d', database, '-XqAt', '-U', 'postgres',
    '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=terse'], { input, encoding: 'utf8', maxBuffer: 8 << 20 });
  if (r.status !== 0) throw new Error(r.stderr || 'M6_LOCAL_DATABASE_FAILED');
  return r.stdout.trim();
}

describe.skipIf(process.env.M6_DB_TEST !== 'isolated-local')('M6 read', { timeout: 90000 }, () => {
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
    db('create database absent template postgres');
    db('create database tieronly template postgres');
    db(readFileSync('supabase/migrations/20261217220000_article_length_tier.sql','utf8'),'tieronly');
    for (const file of readdirSync('supabase/migrations').sort().filter(f =>
      /_(m2_institution_heads|m4_review|m5_backfill|article_length_tier|m6_entity_read|m6_research_queue)\.sql$/.test(f))) {
      apply('supabase/migrations/' + file);
    }
    db('create database frequent template postgres');
  }, 120000);

  it.each(['production','rehearsal'])('checks %s probes before, during and after install', runner => {
    const probes = execFileSync('/bin/bash',['scripts/entities/'+runner+'-migrate.sh','probes'],
      {encoding:'utf8',env:{NODE_ENV:'test',PATH:'/usr/bin:/bin',HOME:'/nonexistent'}}).trim().split('\n')
      .map(line => line.slice(line.indexOf('|')+1));
    const query = 'select '+probes.map(p => "coalesce(("+p+")::text,'partial')").join(',')+';';
    const states = (database: string) => db('begin read only; '+query+'commit;',database);
    expect(states('absent')).toBe('false|false|false|false|false|false');
    expect(states('tieronly')).toBe('false|false|false|true|false|false');
    expect(states('postgres')).toBe('true|true|true|true|true|true');
    expect(db('begin; alter table articles disable trigger articles_set_length; drop index m6_moves; '+
      'drop policy m6_jobs_read on entity_research_jobs; '+query+'rollback;'))
      .toBe('true|true|true|partial|partial|partial');
  });
  afterAll(() => command('rm','-f',container), 30000);

  it('isolates pending research and deduplicates retries per client', () => {
    const write = "insert into entity_research_jobs(scope_digest,request_digest,request) values(repeat('a',64),repeat('b',64),'{}') on conflict(scope_digest,request_digest) do nothing;";
    for (const role of ['anon','authenticated','openpulse_discovery_worker']) {
      expect(() => db('set role '+role+'; '+write)).toThrow(/permission denied/);
      expect(() => db('set role '+role+'; select * from entity_research_jobs')).toThrow(/permission denied/);
    }
    expect(db('set role service_role; '+write+write+"select count(*) from entity_research_jobs where state='queued'")).toBe('1');
  });

  it('uses the index, bounds reads and follows moved occurrences', () => {
    const a = randomUUID(), b = randomUUID();
    db(`insert into entities(id,name,slug,type) values ('${a}','Example','a','person'),('${b}','Example','b','person');
      insert into entity_discovery_v2_registry values(repeat('a',64),now(),current_date,'{}','{}');
      insert into articles(title,content,published_at) select 'Report',repeat('word ',60),now() from generate_series(1,10000);
      update entity_discovery_v2_queue set state='saved';
      insert into entity_discovery_v2_mentions(job_id,registry_revision,extraction_version,resolver_version,payload,payload_bytes)
      select job_id,repeat('a',64),'v','v',jsonb_build_object('sourceDate','2026-01-01','entries',
        jsonb_build_array(jsonb_build_array('Example',0,0,case when job_id<=101 then '${a}' else gen_random_uuid()::text end,
        array[0],array[0,7]))),200 from entity_discovery_v2_queue;
      vacuum analyze entity_discovery_v2_mentions;`);
    const plan = db(`explain (analyze, costs off) select job_id from entity_discovery_v2_mentions where
      payload->'entries' @> jsonb_build_array(jsonb_build_array('${a}'::text))`);
    expect(plan).toContain('m6_entries_gin');
    process.stdout.write('M6_INDEX ' + db("select pg_relation_size('m6_entries_gin')") + ' bytes ' +
      plan.split('\n').find(line => line.includes('m6_entries_gin')) + '\n');
    const read = (id: string, args='') => JSON.parse(db(`set role service_role; select m6_entity_evidence(array['${id}'::uuid]${args})`))[0];
    for (const role of ['anon','authenticated','openpulse_discovery_worker']) {
      expect(() => db(`set role ${role}; select m6_entity_evidence(array['${a}'::uuid])`)).toThrow(/permission denied/);
    }
    expect(() => db(`select m6_entity_evidence(array_fill('${a}'::uuid,array[5]))`)).toThrow(/M6_INVALID/);
    expect(read(a).records).toHaveLength(40);
    expect(read(a,',null,null,200').records).toHaveLength(100);
    expect(read(a,", '2026-02-01'").records).toHaveLength(0);
    expect(read(b).records).toHaveLength(0);
    const moved = read(a).records[0].record_id;
    db(`insert into entity_publication_internal.m4_approvals values(repeat('b',64));
      insert into entity_m4_queue(id,item) values(repeat('c',64),'{}');
      insert into entity_m4_decisions(digest,item_id,envelope,action) values(repeat('b',64),repeat('c',64),'{}','merge');
      insert into entity_m4_changes(receipt,kind,record_id,old_person,new_person,evidence)
      values(repeat('b',64),'mention','101:1:0','${a}','${b}','review');`);
    expect(read(a).records[0].record_id).not.toBe(moved);
    expect(read(b).records).toMatchObject([{ record_id:moved, tier:'medium' }]);
  });

  it('reads the newest verified links for a frequent subject across 6000 records of 40 entries', () => {
    const target = randomUUID(), other = randomUUID();
    const sql = (q: string) => db(q,'frequent');
    sql(`insert into entities(id,name,slug,type) values ('${target}','Fixture','frequent','person'),
        ('${other}','Other','infrequent','person');
      insert into entity_discovery_v2_registry values(repeat('d',64),now()+interval '1 day',current_date,'{}','{}');
      insert into articles(title,content,published_at)
        select 'Fixture',repeat('word ',60),now() from generate_series(1,6000);
      insert into entity_discovery_v2_mentions(job_id,registry_revision,extraction_version,resolver_version,payload,payload_bytes)
      select q.job_id,repeat('d',64),'v','v',
        jsonb_build_object('sourceDate',date '2025-01-01'+(q.job_id%365)::int,'entries',
          jsonb_agg(jsonb_build_array('Fixture '||i,0,0,case when i=40 then '${target}' else gen_random_uuid()::text end,
            array[0],array[i,i+5]) order by i)),4096
      from entity_discovery_v2_queue q cross join generate_series(1,40) i where q.state='pending' group by q.job_id;
      update entity_discovery_v2_queue set state='saved' where state='pending';
      vacuum analyze entity_discovery_v2_mentions;`);
    const read = (id: string) => `select m6_entity_evidence(array['${id}'::uuid])->0->'records'`;
    const times = Array.from({length:3}, () =>
      JSON.parse(sql('set statement_timeout=2000; set role service_role; explain (analyze,format json) '+read(target)))[0]['Execution Time']);
    process.stdout.write('M6_FREQUENT_MS '+JSON.stringify(times)+'\n');
    const records = JSON.parse(sql('set role service_role; '+read(target)));
    expect(records).toHaveLength(40);
    expect(records[0].day).toBe('2025-12-31');
    expect(records[0].start_char).toBe(40);
    // Corrections can invalidate an entire first page. Keep looking for older links.
    sql(`insert into entity_publication_internal.m4_approvals values(repeat('e',64));
      insert into entity_m4_queue(id,item) values(repeat('c',64),'{}');
      insert into entity_m4_decisions(digest,item_id,envelope,action) values(repeat('e',64),repeat('c',64),'{}','merge');
      insert into entity_m4_changes(receipt,kind,record_id,old_person,new_person,evidence)
      select repeat('e',64),'mention',job_id||':40:0','${target}','${other}','review'
      from entity_discovery_v2_mentions order by (payload->>'sourceDate')::date desc,job_id desc limit 50;`);
    const remaining = JSON.parse(sql(read(target)));
    expect(remaining).toHaveLength(40);
    expect(remaining[0].day < records[0].day).toBe(true);
    expect(JSON.parse(sql(read(other)))[0].record_id).toBe(records[0].record_id);
  });
});
