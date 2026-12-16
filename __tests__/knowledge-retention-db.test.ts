import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it.runIf(process.env.KNOWLEDGE_RETENTION_DB_TEST === 'isolated-local')('bounds retention by age and the slowest cursor on isolated Postgres', () => {
  const name = 'knowledge-index-' + randomUUID();
  function docker(args: string[], input = '') {
    return execFileSync('/usr/bin/docker', ['--host', 'unix:///var/run/docker.sock', ...args],
      { input, encoding: 'utf8', timeout: 60000, stdio: 'pipe' }).trim();
  }
  const sql = (input: string) => docker(['exec', '-i', name, 'psql', '-XqAtw', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1'], input);
  docker(['run', '--pull=never', '--network=none', '--tmpfs', '/var/lib/postgresql/data', '--rm', '-d', '--name', name,
    '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', 'postgres:17-alpine', '-c', 'listen_addresses=']);
  try {
    docker(['exec', name, 'sh', '-c', 'until [ "$(cat /proc/1/comm)" = postgres ] && pg_isready -q -U postgres; do sleep .25; done']);
    sql('create role service_role; create role anon; create role authenticated; create table knowledge_chunks(id uuid primary key,content text);');
    const migration = readFileSync('supabase/migrations/20261216090000_knowledge_index.sql', 'utf8');
    sql(migration);
    sql(migration);
    const retention = readFileSync('supabase/migrations/20261216180000_knowledge_index_retention.sql', 'utf8');
    sql(retention);
    sql(retention);
    const prune = 'select prune_knowledge_index_changes()';
    for (const role of ['anon', 'authenticated']) {
      expect(() => sql(`set role ${role}; ${prune}`)).toThrow(/permission denied/);
    }
    const run = () => sql(`set role service_role; ${prune}`);
    sql(`insert into knowledge_index_changes(chunk_id,op,at)
      select gen_random_uuid(),'delete',now()-interval '8 days' from generate_series(1,1006);
      update knowledge_index_changes set at=now() where seq=2;`);
    expect(run()).toBe('0');
    sql("insert into knowledge_index_state(index_name,last_seq) values ('kc-v1',1006), ('kc-v2',4)");
    expect(run()).toBe('2');
    expect(sql('select array_agg(seq order by seq) from knowledge_index_changes where seq<=5')).toBe('{2,4,5}');
    sql("update knowledge_index_state set last_seq=1006 where index_name='kc-v2'");
    expect(run()).toBe('1000');
    expect(run()).toBe('2');
    expect(run()).toBe('0');
    expect(sql('select array_agg(seq order by seq) from knowledge_index_changes')).toBe('{2,1006}');
  } finally {
    docker(['rm', '-f', name]);
  }
}, 150000);
