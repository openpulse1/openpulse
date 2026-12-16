import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const fixture = `
from load import apply, validate, Refusal
from iec import cite
ref = cite('fixture.xls', 'a'*64, 'By-election', 'r1c2')
def contest(code):
    rows = [dict(party=p,votes=v,seats=s,allocated=s,source=ref,seat_source=ref)
            for p,v,s in [('Blue',7,1),('Red',5,0)]]
    return dict(level='ward', code=code, council='EC100', ballot='ward', seats=1,
                registered=18,cast=13,valid=12,spoilt=1,source=ref,results=rows)
batch = dict(id='fixture', name='Fixture', year=2021, date='2023-01-01', kind='by-election',
             contests=[contest('21001001'),contest('21001002')],events=[])
c = batch['contests'][1]
`;

function python(code: string, url = '') {
  const child = spawnSync('/usr/bin/env', ['python3', '-B', '-c', fixture + '\n' + code], {
    cwd: 'scripts/elections', input: '', encoding: 'utf8',
    env: { NODE_ENV: 'test', PATH: '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME, ELECTION_DATABASE_URL: url },
  });
  if (child.status !== 0) throw Error('Local election fixture failed');
  return child.stdout.trim();
}

it.each(['c["valid"] += 1', 'c["cast"] -= 1', 'c["seats"] = 2',
  'c["results"][0]["allocated"] = 0', 'ref["location"] = ""', 'ref["sha256"] = "wrong"'])(
  'refuses a bad contest before any database access (%s)', edit => {
    expect(python(edit + '\ntry: validate(c)\nexcept Refusal: print("refused")')).toBe('refused');
  });

describe.skipIf(process.env.ELECTION_DB_TEST !== 'isolated-local')('election transaction in disposable PostGIS', () => {
  const name = 'election-local-' + randomUUID();
  let folder: string, socket: string, url: string;
  const docker = (...args: string[]) => execFileSync('/usr/bin/docker',
    ['--host', 'unix:///var/run/docker.sock', ...args], { stdio: 'pipe', timeout: 90000 });
  const sql = (input: string) => execFileSync('/usr/bin/psql', ['-XqAtw', '-v', 'ON_ERROR_STOP=1'], {
    input, encoding: 'utf8', stdio: 'pipe', env: { NODE_ENV: 'test', PGHOST: socket, PGUSER: 'postgres', PGDATABASE: 'postgres' },
  }).trim();
  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), 'elections-'));
    socket = join(folder, 'socket');
    mkdirSync(socket);
    // The parent is private. Only the container sees the child mount.
    chmodSync(socket, 0o777);
    url = 'postgresql://postgres@/postgres?host=' + socket;
    docker('run', '-d', '--name', name, '--rm', '--pull=never', '--network=none', '--user', 'postgres',
      '--entrypoint', 'sh', '--tmpfs', '/tmp:rw,size=512m', '-v', socket + ':/sock',
      'public.ecr.aws/supabase/postgres:17.6.1.009', '-c',
      'initdb -D /tmp/db -U postgres -A trust --locale=C -E UTF8 >/dev/null && exec postgres -D /tmp/db -k /sock -c listen_addresses= -c fsync=off');
    docker('exec', name, 'sh', '-c', 'until pg_isready -q -h /sock -U postgres; do sleep .25; done');
    const migration = (file: string) => readFileSync('supabase/migrations/' + file + '.sql', 'utf8');
    sql(`create role anon; create role authenticated; create role service_role;
      create table source_files(id uuid primary key);
      create table source_authority_profiles(id uuid primary key);
      create function update_updated_at() returns trigger language plpgsql as $$begin return new;end$$;
      ${migration('20260704201946_geography_boundary_foundation')}
      grant select on geo_wards,geo_provinces,geo_municipalities,geo_districts to service_role;
      create policy fixture on geo_wards for select to service_role using (true);
      insert into geo_wards(ward_code,version_year) values ('21001001',2021),('21001002',2026);`);
    for (let i = 0; i < 2; i++) sql(migration('20261216010000_election_tables'));
  }, 180000);
  afterAll(() => {
    try { docker('rm', '-f', name); } finally { rmSync(folder, { recursive: true, force: true }); }
  }, 90000);

  it('rolls back invalid inputs and accepts the same receipt only once', () => {
    const refused = 'try: apply(batch)\nexcept Refusal: print("refused")';
    expect(python('c["code"]="21001001"\n' + refused, url)).toBe('refused');
    expect(sql('select count(*) from elections')).toBe('0');
    expect(python('print(apply(batch)["replay"],apply(batch)["replay"])', url)).toBe('False True');
    expect(python('batch["name"]="Changed"\n' + refused, url)).toBe('refused');
    expect(sql('select count(*) from electoral_results')).toBe('4');
    expect(sql('select geography_code,ward_id is not null,unlinked_reason from election_contests order by 1'))
      .toBe('21001001|t|\n21001002|f|no ward for code and boundary year');
    expect(sql("set role service_role; select party,margin,citations->'winner'->>'location' from election_ward('fixture','21001001')"))
      .toBe('Blue|2|r1c2');
    expect(sql(`select count(*) from pg_policies where policyname='election_service' and 'service_role'=any(roles)`)).toBe('5');
    expect(sql(`select has_table_privilege('anon','electoral_results','select'),
      has_function_privilege('authenticated','election_ward(text,text)','execute')`)).toBe('f|f');
  }, 30000);
});
