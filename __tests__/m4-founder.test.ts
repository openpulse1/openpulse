import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { initKeys, loadKeys, recordSql, review, sastNow } from '../scripts/m4-founder';
import { sha256, stableJson } from '../lib/entities/discovery';

const person = '11111111-1111-4111-8111-111111111111';
const item = { origin: 'ambiguous', reason: 'two people share the surname', pointer: 'articles/abc', candidates: [person], mention: 'm1' };
const row = { id: sha256(stableJson(item)), previous: null, item, candidates: [{ id: person, name: 'Example Person' }] };

function harness(answers: string[], rows: unknown = [row]) {
  const writes: string[] = [];
  const said: string[] = [];
  const db = {
    exportJson: (sql: string) => (sql === 'queue' ? rows : []),
    write: (sql: string) => { writes.push(sql); return (/values \('([a-f0-9]{64})'\)/u.exec(sql) ?? [])[1] ?? ''; },
  };
  const io = { ask: async () => answers.shift() ?? 'q', say: (...l: string[]) => { said.push(...l); } };
  return { db, io, writes, said };
}

describe('guided founder review', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const keys = { privateKey, publicKey };
  const sql = { queue: 'queue', sources: 'sources' };

  it('records an accepted match only after a typed yes, signed and pinned in one transaction', async () => {
    const h = harness(['1', 'n', 'Office and province match', 'yes']);
    const receipts = mkdtempSync(join(tmpdir(), 'm4f-'));
    expect(await review(h.db, h.io, keys, sql, receipts)).toBe(1);
    expect(h.writes).toHaveLength(1);
    const statement = h.writes[0];
    expect(statement.startsWith('begin isolation level read committed;')).toBe(true);
    expect(statement).toContain('insert into entity_publication_internal.m4_approvals');
    expect(statement).toContain('set local role service_role;');
    expect(statement).toMatch(/select public\.m4_decide\(\$m4_[a-f0-9]{16}\$\{/u);
    expect(statement).toContain('"action":"accept"');
    expect(statement).toContain('"accuracy":"wrong"');
    expect(statement).toContain(`"person":"${person}"`);
    const [file] = readdirSync(receipts);
    expect(statSync(join(receipts, file)).mode & 0o077).toBe(0);
    expect(h.said.some(l => l.includes('Example Person'))).toBe(true);
  });

  it('writes nothing without yes, without a reason, or on skip and quit', async () => {
    for (const answers of [['1', 'y', 'reason', 'no'], ['r', 'y', ''], ['s'], ['q'], ['7']]) {
      const h = harness(answers);
      expect(await review(h.db, h.io, keys, sql, mkdtempSync(join(tmpdir(), 'm4f-')))).toBe(0);
      expect(h.writes).toHaveLength(0);
    }
  });

  it('defers without scoring and rejects with a person-free decision', async () => {
    const h = harness(['d', 'Need the transcript', 'yes']);
    await review(h.db, h.io, keys, sql, mkdtempSync(join(tmpdir(), 'm4f-')));
    expect(h.writes[0]).toContain('"action":"defer"');
    expect(h.writes[0]).toContain('"accuracy":"unscored"');
    const r = harness(['r', 'not sure', 'Different person entirely', 'yes']);
    await review(r.db, r.io, keys, sql, mkdtempSync(join(tmpdir(), 'm4f-')));
    expect(r.writes[0]).toContain('"action":"reject"');
    expect(r.writes[0]).toContain('"person":null');
  });

  it('refuses a refused export and says when nothing is waiting', async () => {
    await expect(review(harness([], null).db, harness([]).io, keys, sql, tmpdir())).rejects.toThrow('EXPORT_REFUSED');
    const h = harness([], []);
    expect(await review(h.db, h.io, keys, sql, tmpdir())).toBe(0);
    expect(h.said).toContain('Nothing is waiting for review.');
  });

  it('keeps the envelope out of SQL text and validates the digest', () => {
    const tricky = { decision: { note: "it's $m4_x$ ; drop table x; --" }, signature: 'a' };
    const statement = recordSql(tricky, 'c'.repeat(64));
    const tag = /\$(m4_[a-f0-9]{16})\$/u.exec(statement)![1];
    expect(JSON.stringify(tricky)).not.toContain(tag);
    expect(() => recordSql(tricky, "x'); drop")).toThrow('DIGEST');
  });

  it('creates a private key pair once and refuses to overwrite it', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'm4k-')), 'keys');
    initKeys(dir);
    expect(statSync(join(dir, 'founder-private.pem')).mode & 0o077).toBe(0);
    expect(loadKeys(dir).privateKey.asymmetricKeyType).toBe('ed25519');
    expect(() => initKeys(dir)).toThrow('KEY_EXISTS');
  });

  it('stamps SAST time with its offset', () => {
    expect(sastNow(new Date('2026-12-16T08:00:00Z'))).toBe('2026-12-16T10:00:00.000+02:00');
  });
});
