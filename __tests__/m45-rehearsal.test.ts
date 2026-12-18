import { execFileSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { firstArticles, rehearsalDb, rehearsalKey } from '../scripts/entities/m45-rehearsal';

const env = { PGDATABASE: 'openpulse_rehearsal', PGHOST: 'fixture.invalid' };
const stub = () => ({ exportJson: vi.fn(() => ({})), write: vi.fn(() => '0') });

describe('offline rehearsal boundaries', () => {
  it('prints probes in dependency order without authenticating or connecting', () => {
    const rows = execFileSync('/bin/bash', ['scripts/entities/rehearsal-migrate.sh', 'probes'],
      { encoding: 'utf8', env: { NODE_ENV: 'test', PATH: '/usr/bin:/bin', HOME: '/nonexistent' } }).trim().split('\n');
    expect(rows.map(row => row.split('|')[0])).toEqual(['20261215180000_m2_institution_heads.sql',
      '20261215200000_m4_review.sql', '20261216190000_m5_backfill.sql',
      '20261217220000_article_length_tier.sql','20261218060000_m6_entity_read.sql',
      '20261218061000_m6_research_queue.sql']);
    expect(execFileSync('/bin/bash',['scripts/entities/production-migrate.sh','probes'],
      {encoding:'utf8',env:{NODE_ENV:'test',PATH:'/usr/bin:/bin',HOME:'/nonexistent'}}).trim().split('\n')).toEqual(rows);
    for (const row of rows) {
      expect(row).toContain('then true when');
      expect(row).toContain('then null else false end');
    }
    expect(rows[1]).toContain('expires_at=excluded.expires_at');
    expect(rows[1]).toContain('if jsonb_array_length(keys)=0 then continue; end if;');
    expect(rows[1]).toContain('else public.m4_admit(batch) end');
    expect(rows[2]).toContain('openpulse_m5_backfill');
    expect(rows[2]).toContain('inventory_stamp');
  });

  it('never loads a production signing key and returns no key or receipt', async () => {
    expect(await rehearsalKey()).toEqual({ rehearsalOnly: true, selfTest: true, privateKeyExportable: false });
  });

  it('refuses production, enabled timers and unguarded writes', () => {
    const db = stub();
    for (const config of [{ PGDATABASE: 'openpulse' }, { ENTITY_REVIEW_ADMISSION_ENABLED: 'true' }, { PGSERVICE: 'alias' }])
      expect(() => rehearsalDb(db, { ...env, ...config })).toThrow('REHEARSAL_ONLY');
    const bounded = rehearsalDb(db, env);
    expect(() => bounded.write('select 1')).toThrow('TRANSACTION_REQUIRED');
    expect(db.write).not.toHaveBeenCalled();
    bounded.write('begin isolation level read committed; select 1; commit;');
    bounded.exportJson('select 1');
    for (const method of [db.write, db.exportJson]) expect(method).toHaveBeenCalledWith(
      expect.stringMatching(/current_database\(\)<>'openpulse_rehearsal'[\s\S]+select 1/u));
  });

  it('stages only a fresh first page of 100 articles', () => {
    const rows = Array.from({ length: 256 }, (_, i) => ({ key: 'articles/' + i }));
    const page = (after: string, input = rows) => firstArticles({ ...stub(), exportJson: () => ({ after, rows: input }) })
      .exportJson('select public.m5_page(');
    expect(page('')).toEqual({ after: '', rows: rows.slice(0, 100) });
    expect(() => page('processed')).toThrow('FRESH_100_ARTICLES_REQUIRED');
    expect(() => page('', rows.slice(0, 99))).toThrow('FRESH_100_ARTICLES_REQUIRED');
    expect(() => page('', [{ key: 'documents/1' }, ...rows])).toThrow('FRESH_100_ARTICLES_REQUIRED');
  });
});
