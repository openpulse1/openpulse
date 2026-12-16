import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { KNOWLEDGE_DOCUMENT_TYPES } from '../lib/knowledge/document-types';

it.runIf(process.env.MADLANGA_TRANSCRIPT_DB_TEST === 'isolated-local')('admits transcripts and captures changes on isolated Postgres', () => {
  const name = 'transcript-' + randomUUID();
  function docker(args: string[], input = '') {
    return execFileSync('/usr/bin/docker', ['--host', 'unix:///var/run/docker.sock', ...args],
      { input, encoding: 'utf8', timeout: 60000, stdio: 'pipe' }).trim();
  }
  const sql = (input: string) => docker(['exec', '-i', name, 'psql', '-XqAtw', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1'], input);
  docker(['run', '--pull=never', '--network=none', '--rm', '-d', '--name', name,
    '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', 'postgres:17-alpine', '-c', 'listen_addresses=']);
  try {
    docker(['exec', name, 'sh', '-c', 'until [ "$(cat /proc/1/comm)" = postgres ] && pg_isready -q -U postgres; do sleep .25; done']);
    sql('create role service_role; create role anon; create role authenticated;');
    const old = KNOWLEDGE_DOCUMENT_TYPES.filter(t => t !== 'hearing_transcript').join("','");
    for (const table of ['knowledge_chunks', 'knowledge_chunk_staging']) {
      sql(`create table ${table}(id uuid primary key default gen_random_uuid(),
        document_type text not null check (document_type in ('${old}')));`);
    }
    sql(readFileSync('supabase/migrations/20261216090000_knowledge_index.sql', 'utf8'));
    const insert = "insert into knowledge_chunk_staging(document_type) values ('hearing_transcript');";
    expect(() => sql(insert)).toThrow(/check constraint/);
    sql(readFileSync('supabase/migrations/20261216213000_hearing_transcript_type.sql', 'utf8'));
    sql(insert);
    expect(sql(`insert into knowledge_chunks select * from knowledge_chunk_staging;
      select op from knowledge_index_changes;`)).toBe('upsert');
    expect(() => sql(insert.replace('hearing_transcript', 'unknown'))).toThrow(/check constraint/);
  } finally {
    docker(['rm', '-f', name]);
  }
}, 150000);

it('checks all redacted layouts, privacy, boundaries and offline release replay', () => {
  const result = execFileSync('/usr/bin/python3', ['-B', 'scripts/test-madlanga-transcripts.py'],
    { encoding: 'utf8', stdio: 'pipe', timeout: 45000 });
  expect(JSON.parse(result)).toMatchObject({ provider_calls: 0, database_writes: 0 });
}, 60000);
