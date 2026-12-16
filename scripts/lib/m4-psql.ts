/** psql runner for the founder review. Connection comes from PG* variables set by scripts/m4-founder.sh. */
import { spawnSync } from 'node:child_process';
import type { Db } from '../m4-founder';

function run(input: string) {
  const r = spawnSync('/usr/bin/psql', ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=terse'],
    { input, encoding: 'utf8', maxBuffer: 64 << 20, env: process.env });
  // Error text can quote statement values; report only that the database refused.
  if (r.status !== 0) throw Error('DATABASE_REFUSED');
  return r.stdout.trim();
}

/** One statement ending in exactly one semicolon. */
export function statement(sql: string) {
  const body = sql.trim();
  return body.endsWith(';') ? body : body + ';';
}

export function psqlDb(): Db {
  return {
    exportJson(sql) {
      const out = run('begin isolation level repeatable read read only;\n' + statement(sql) + '\ncommit;');
      const line = out.split('\n').filter(Boolean).at(-1) ?? '';
      return line ? JSON.parse(line) : null;
    },
    write(sql) { return run(sql).split('\n').filter(Boolean).at(-1) ?? ''; },
  };
}
