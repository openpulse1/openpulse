import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it.runIf(process.env.KNOWLEDGE_INDEX_DB_TEST === 'isolated-local')('captures committed operations and fences writers on isolated Postgres', () => {
  const name = 'knowledge-index-' + randomUUID();
  function docker(args: string[], input = '') {
    return execFileSync('/usr/bin/docker', ['--host', 'unix:///var/run/docker.sock', ...args],
      { input, encoding: 'utf8', timeout: 60000, stdio: 'pipe' }).trim();
  }
  const sql = (input: string) => docker(['exec', '-i', name, 'psql', '-XqAtw', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1'], input);
  docker(['run', '--pull=never', '--network=none', '--rm', '-d', '--name', name,
    '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', 'postgres:17-alpine', '-c', 'listen_addresses=']);
  try {
    docker(['exec', name, 'sh', '-c', 'until [ "$(cat /proc/1/comm)" = postgres ] && pg_isready -q -U postgres; do sleep .25; done']);
    sql('create role service_role; create role anon; create role authenticated; create table knowledge_chunks(id uuid primary key,content text);');
    const migration = readFileSync('supabase/migrations/20261216090000_knowledge_index.sql', 'utf8');
    sql(migration);
    sql(migration);
    const id = randomUUID();
    expect(sql(`insert into knowledge_chunks values ('${id}','first');
      update knowledge_chunks set content='second';
      begin; delete from knowledge_chunks; rollback;
      delete from knowledge_chunks; set role service_role;
      select seq,op,chunk_id,at is not null from knowledge_index_changes order by seq;`))
      .toBe(`1|upsert|${id}|t\n2|upsert|${id}|t\n4|delete|${id}|t`);
    const owner = randomUUID();
    const claim = `select claim_knowledge_index('kc-v1','${owner}')`;
    expect(sql(`set role service_role; ${claim}->>'cursor'; ${claim} is null;`)).toBe('0\nt');
    expect(() => sql(`set role service_role; select checkpoint_knowledge_index('kc-v1',gen_random_uuid(),4,null,true)`)).toThrow();
    expect(sql(`set role service_role; select checkpoint_knowledge_index('kc-v1','${owner}',4,2,true);
      ${claim}->>'cursor'; select diff_since is not null from knowledge_index_state;`)).toBe('4\nt');
    expect(sql(`select has_table_privilege('anon','knowledge_index_changes','select'),
      has_table_privilege('authenticated','knowledge_index_state','select'),
      has_function_privilege('anon','claim_knowledge_index(text,uuid)','execute'),
      has_table_privilege('service_role','knowledge_index_changes','insert');
      select count(*) from pg_policies p join pg_class c on c.relname=p.tablename
      where c.relrowsecurity and p.tablename in ('knowledge_index_changes','knowledge_index_state') and 'service_role'=any(p.roles);`)).toBe('f|f|f|f\n2');
  } finally {
    docker(['rm', '-f', name]);
  }
}, 150000);
