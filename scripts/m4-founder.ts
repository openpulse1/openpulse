/**
 * Guided founder review for M4: one command per sitting, no hand-written JSON.
 *
 *   scripts/m4-founder.sh init      once: creates the founder signing key
 *   scripts/m4-founder.sh review    shows each open item, asks for a choice and a note,
 *                                   then records it after a typed yes
 *
 * The decision is still signed with the founder's Ed25519 key, verified against the
 * trusted public key and pinned before public.m4_decide runs, all in one transaction.
 * Corrections (split, merge, retract) stay on the reviewed file protocol in
 * docs/phase-3/entity-intelligence/m4-review.md: this command only accepts, rejects or defers.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { reviewSheet, signDecision, verifyDecision } from './m4-review';

export interface Db {
  /** One JSON cell from a read-only, repeatable-read snapshot. */
  exportJson(sql: string): unknown;
  /** Runs statements in one read-committed transaction; returns the last output line. */
  write(sql: string): string;
}
export interface Io { ask(question: string): Promise<string>; say(...lines: string[]): void }

export const keyDir = (home = homedir()) => join(home, '.openpulse', 'm4');
const PRIVATE = 'founder-private.pem';
const PUBLIC = 'founder-public.pem';

export function initKeys(dir = keyDir()) {
  if (existsSync(join(dir, PRIVATE)) || existsSync(join(dir, PUBLIC))) throw Error('KEY_EXISTS');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  writeFileSync(join(dir, PRIVATE), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  writeFileSync(join(dir, PUBLIC), publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o600, flag: 'wx' });
}

export function loadKeys(dir = keyDir()): { privateKey: KeyObject; publicKey: KeyObject } {
  const path = join(dir, PRIVATE);
  const stat = statSync(path);
  if (!stat.isFile() || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) throw Error('PRIVATE_KEY_MODE');
  return { privateKey: createPrivateKey(readFileSync(path)), publicKey: createPublicKey(readFileSync(join(dir, PUBLIC))) };
}

interface Row { occurrences?: number; examples?: string[]; id: string; previous: string | null; item: { origin: string; reason: string; pointer: string;
  surface?: string; candidates: string[] }; candidates: Array<{ id: string; name: string }> }

/** SAST wall-clock time with its offset, as the decision schema expects. */
export function sastNow(now = new Date()) {
  return new Date(now.getTime() + 2 * 3600000).toISOString().replace('Z', '+02:00');
}

/** A dollar-quote tag the payload cannot contain, so the envelope is never spliced into SQL text. */
function dollar(text: string) {
  let tag: string;
  do tag = 'm4_' + randomBytes(8).toString('hex'); while (text.includes(tag));
  return '$' + tag + '$' + text + '$' + tag + '$';
}

export function recordSql(signed: unknown, digest: string) {
  if (!/^[a-f0-9]{64}$/u.test(digest)) throw Error('DIGEST');
  return ['begin isolation level read committed;',
    `insert into entity_publication_internal.m4_approvals(digest) values ('${digest}') on conflict do nothing;`,
    'set local role service_role;',
    `select public.m4_decide(${dollar(JSON.stringify(signed))}::jsonb);`,
    'commit;'].join('\n');
}

const SCORED = new Set(['sample', 'ambiguous', 'name_candidate']);

export async function review(db: Db, io: Io, keys: ReturnType<typeof loadKeys>, sql: { queue: string; sources: string },
  receipts: string, now: () => Date = () => new Date()) {
  const rows = (db.exportJson(sql.queue) ?? null) as Row[] | null;
  if (rows === null) throw Error('EXPORT_REFUSED');
  if (!rows.length) { io.say('Nothing is waiting for review.'); return 0; }
  const sources = (db.exportJson(sql.sources) ?? []) as Array<{ source: string; recordId: string; text: string }>;
  let recorded = 0;
  for (const [n, row] of rows.entries()) {
    const own = sources.filter(s => row.item.pointer.split('#')[0] === s.source + '/' + s.recordId);
    io.say('', `Item ${n + 1} of ${rows.length}`, reviewSheet([row], own).split('\n').slice(3).join('\n'));
    if (row.occurrences) {
      io.say('Grouped review · ' + row.occurrences + ' mentions',
        'Your answer closes this ticket only. Each mention needs separate proof before linking.',
        ...(row.examples ?? []).map(pointer => '  Example ' + pointer));
    }
    const names = row.item.candidates.map(id => row.candidates.find(c => c.id === id)?.name ?? 'unavailable');
    names.forEach((name, i) => io.say(`  ${i + 1}  ${name}`));
    io.say('  r  none of these is right (reject)', '  d  decide later (defer)', '  s  skip for now', '  q  stop');
    const pick = (await io.ask('Your choice: ')).trim().toLowerCase();
    if (pick === 'q') break;
    if (pick === 's' || !pick) continue;
    const index = Number(pick) - 1;
    const choices: Record<string, string> = { r: 'reject', d: 'defer' };
    const action = choices[pick] ?? (Number.isInteger(index) && names[index] ? 'accept' : null);
    if (!action) { io.say('Not a choice; skipped.'); continue; }
    let accuracy: 'correct' | 'wrong' | 'unscored' = 'unscored';
    if (!row.occurrences && action !== 'defer' && SCORED.has(row.item.origin)) {
      const a = (await io.ask('Did the automatic match get this right? y / n / not sure: ')).trim().toLowerCase();
      const scores: Record<string, 'correct' | 'wrong'> = { y: 'correct', n: 'wrong' };
      accuracy = scores[a] ?? 'unscored';
    }
    const note = (await io.ask('Why (one line): ')).trim();
    if (!note) { io.say('A reason is required; skipped.'); continue; }
    const person = action === 'accept' ? row.item.candidates[index] : null;
    const decision = { version: 'm4-founder-v1', reviewer: 'founder', item: row.id, previous: row.previous,
      reviewedAt: sastNow(now()), action, note, evidence: (row.occurrences ? 'Grouped triage only at ' : 'Founder read the passage at ') + row.item.pointer,
      accuracy, person, targets: [], changes: [] };
    io.say(`About to record: ${action}${person ? ' as ' + names[index] : ''} — "${note}"`);
    if ((await io.ask('Type yes to record it: ')).trim() !== 'yes') { io.say('Not recorded.'); continue; }
    const signed = signDecision(decision, keys.privateKey);
    const digest = verifyDecision(signed, keys.publicKey);
    const out = db.write(recordSql(signed, digest));
    if (!out.includes(digest)) throw Error('RECORD_UNCONFIRMED');
    mkdirSync(receipts, { recursive: true, mode: 0o700 });
    writeFileSync(join(receipts, digest + '.json'), JSON.stringify(signed, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    io.say('Recorded.');
    recorded++;
  }
  io.say(`${recorded} decision${recorded === 1 ? '' : 's'} recorded.`);
  return recorded;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [mode] = process.argv.slice(2);
  (async () => {
    if (mode === 'init') { initKeys(); console.log('Signing key created in ' + keyDir() + '. Keep it private.'); return; }
    const { psqlDb } = await import('./lib/m4-psql');
    if (mode !== 'review') {
      const { admissionCommand } = await import('./m4-admission');
      return admissionCommand(psqlDb(), process.argv.slice(2));
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      await review(psqlDb(), { ask: q => rl.question(q), say: (...l: string[]) => l.forEach(x => console.log(x)) },
        loadKeys(), { queue: readFileSync('scripts/sql/m4-export-review.sql', 'utf8'),
          sources: readFileSync('scripts/sql/m3-export-sources.sql', 'utf8') }, join(keyDir(), 'receipts'));
    } finally { rl.close(); }
  })().catch(e => {
    const code = e instanceof Error && /^[A-Z_]+$/u.test(e.message) ? e.message : 'REFUSED';
    console.error('M4 review stopped: ' + code + '. Nothing further was recorded.');
    process.exitCode = 1;
  });
}
