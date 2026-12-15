/** Offline only. See docs/phase-3/entity-intelligence/m4-review.md for the file protocol. */
import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { REASON_CODES } from '../lib/entities/discovery-v2/compact';
import { sha256, stableJson } from '../lib/entities/discovery';
import { m2PayloadSchema, m2ValidationEvidence } from '../lib/entities/m2-publication-contract';
import { validateM2Publication } from '../lib/entities/m2-publication-validator';
import { m2PersonNameCandidate } from '../lib/entities/m2-person-name';
import { normalizeEntityName } from '../lib/ai/entity-name-matcher';

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const text = z.string().max(1000).refine(s => s.trim().length > 0);
const id = z.uuid().refine(s => s === s.toLowerCase());
const change = z.strictObject({ kind: text, id: text, to: id.nullable(), evidence: text });
const choice = z.strictObject({
  version: z.literal('m4-founder-v1'), reviewer: z.literal('founder'), reviewedAt: z.iso.datetime({ offset: true }),
  item: digest, previous: digest.nullable(), note: text, evidence: text,
  action: z.enum(['accept', 'reject', 'split', 'merge', 'defer', 'retract']),
  accuracy: z.enum(['correct', 'wrong', 'unscored']), person: id.nullable(),
  targets: z.array(z.strictObject({ id, name: text.optional() })).max(2),
  changes: z.array(change).max(10000),
});
const envelope = z.strictObject({ decision: choice, signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/u) });
const hash = (v: unknown) => sha256(stableJson(v));
const privacy = /(?:^|[^\p{L}\d])(?:\d[\s.-]*){12}\d(?![\p{L}\d])/u;
function guard(v: unknown) {
  if (typeof v === 'string' && privacy.test(v)) throw Error('PRIVATE_NUMBER');
  if (v && typeof v === 'object') Object.values(v).forEach(guard);
}
function checkDecision(value: unknown) {
  const d = choice.parse(value);
  guard(d);
  const count = d.action === 'split' ? 2 : Number(d.action === 'merge');
  const correction = count > 0 || d.action === 'retract';
  const people = new Set(d.targets.map(t => t.id));
  const keys = new Set(d.changes.map(c => stableJson([c.kind, c.id])));
  if (count !== d.targets.length || people.size !== count || keys.size !== d.changes.length
    || (correction && !d.person) || (d.person && people.has(d.person))
    || (!correction && d.changes.length) || d.changes.some(c => c.to && !people.has(c.to))
    || (d.action !== 'split' && d.targets.some(t => t.name !== undefined))
    || (d.action === 'defer' && d.accuracy !== 'unscored')) throw Error('INVALID_PLAN');
  return d;
}

export function signDecision(value: unknown, key: KeyObject) {
  if (key.asymmetricKeyType !== 'ed25519' || key.type !== 'private') throw Error('KEY_TYPE');
  const decision = checkDecision(value);
  return { decision, signature: sign(null, Buffer.from(stableJson(decision)), key).toString('base64url') };
}

export function verifyDecision(value: unknown, key: KeyObject) {
  const signed = envelope.parse(value);
  const decision = checkDecision(signed.decision);
  const signature = Buffer.from(signed.signature, 'base64url');
  if (key.asymmetricKeyType !== 'ed25519' || key.type !== 'public' || signature.toString('base64url') !== signed.signature
    || !verify(null, Buffer.from(stableJson(decision)), key, signature)) throw Error('SIGNATURE_INVALID');
  return hash(signed);
}

// Run the actual validator again. No manually supplied verdict can clear or create a hold.
export function heldItems(value: unknown, evidence: unknown, checkedAt: string) {
  const input = z.strictObject({ packageSha256: digest, payload: m2PayloadSchema }).parse(value);
  const proofs = m2ValidationEvidence.parse(evidence);
  const report = validateM2Publication(input, { evidence: proofs, expectedPackageSha256: input.packageSha256, checkedAt });
  if (report.code || !proofs.canonical || !report.canonicalStateCompared) throw Error('INVALID_ADMISSION');
  const people = proofs.canonical.entities.filter(e => e.type === 'person');
  return report.rows.filter(result => result.verdict === 'refused').map(result => {
    const row = input.payload.rows[result.index - 1];
    const data = row.data;
    let name = '';
    if ('personName' in data) name = data.personName;
    else if ('officialName' in data) name = data.officialName;
    else if ('name' in data) name = data.name;
    const candidates = people.filter(p => [p.name, ...p.aliases].some(n => name &&
      (normalizeEntityName(n) === normalizeEntityName(name) || m2PersonNameCandidate(name, n)))).map(p => p.id).sort();
    const item = { origin: 'held_m2', pointer: [input.packageSha256, result.claimSha256, row.source.url, row.source.locator]
      .filter(Boolean).join(' / '), reason: result.codes.join(', '), surface: name, candidates };
    guard(item);
    return item;
  });
}

const numericCode = z.int().nonnegative();
const reviewRows = z.array(z.object({
  id: digest, previous: digest.nullable(), item: z.looseObject({ origin: text, pointer: z.string(), reason: z.string(),
    candidates: z.array(id), codes: z.array(numericCode).optional(), surface: z.string().optional() }),
  candidates: z.array(z.object({ id, name: z.string() })),
}));
const quote = (s: string) => '    ' + s.replace(/\s+/gu, ' ');
function passage(item: z.infer<typeof reviewRows>[number]['item'], index: Map<string, string>) {
  const match = /^(.*)#(\d+)-(\d+)$/u.exec(item.pointer);
  const source = match && index.get(match[1]);
  if (match && source) {
    const start = Number(match[2]), end = Number(match[3]);
    if (sha256(source) !== item.sourceSha256 || start >= end || end > source.length) throw Error('PASSAGE_DRIFT');
    return quote(source.slice(Math.max(0, start - 140), end + 140));
  }
  return quote('Consult the held source at the pointer above.');
}

export function reviewSheet(input: unknown, sources: unknown = []) {
  guard(input);
  const passages = z.array(z.object({ source: text, recordId: text, text: z.string() })).parse(sources);
  const index = new Map(passages.map(r => [r.source + '/' + r.recordId, r.text]));
  if (index.size !== passages.length) throw Error('DUPLICATE_SOURCE');
  const lines = ['# Founder review', '', 'Check the passage, identity anchors and contrary evidence. Defer uncertainty.'];
  for (const { id, previous, item, candidates } of reviewRows.parse(input)) {
    if (hash(item) !== id) throw Error('ITEM_DRIFT');
    lines.push('', '## ' + id, '', quote(item.origin + ' · ' + item.reason), quote(item.pointer),
      quote('Previous receipt ' + (previous ?? 'none')), quote(item.surface ?? 'No surface'));
    if (item.codes) lines.push(quote(item.codes.map(c => REASON_CODES[c] ?? 'Unknown code ' + c).join(', ')));
    lines.push(passage(item, index));
    for (const key of item.candidates) lines.push(quote(key + ' · ' + (candidates.find(p => p.id === key)?.name ?? 'unavailable')));
    if (!item.candidates.length) lines.push(quote('No proposed person'));
  }
  const output = lines.join('\n') + '\n';
  guard(output);
  return output;
}

const n = z.int().nonnegative();
const weekly = z.strictObject({
  start: z.iso.date(), opening: n, incoming: n, outgoing: n, remaining: n,
  days: z.array(z.object({ day: z.iso.date(), bytes: n })),
  decisions: z.array(z.object({ action: choice.shape.action, accuracy: choice.shape.accuracy, digest })),
  impact: z.array(z.object({ receipt: digest, kind: text, count: n, withdrawn: n })),
  publicationCorrections: z.array(z.object({ digest, action: z.enum(['retract', 'supersede']), dependents: n })),
});
const telemetry = z.array(z.object({ at: z.iso.datetime({ offset: true }), route: z.literal('entityDiscoveryWorker'),
  tokenDaysLeft: n.nullable() }));

export function weeklyReport(input: unknown, runs: unknown) {
  const w = weekly.parse(input);
  const start = Date.parse(w.start + 'T00:00:00+02:00');
  const end = start + 7 * 86400000;
  const last = telemetry.parse(runs).filter(r => Date.parse(r.at) >= start && Date.parse(r.at) < end)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
  if (w.opening + w.incoming - w.outgoing !== w.remaining) throw Error('QUEUE_DRIFT');
  const reviewed = w.decisions.filter(d => d.accuracy !== 'unscored');
  const right = reviewed.filter(d => d.accuracy === 'correct').length;
  const lines = ['# Weekly founder review · ' + w.start + ' SAST', '',
    '| Opening | In | Out | Still open |', '|---:|---:|---:|---:|',
    '| ' + [w.opening, w.incoming, w.outgoing, w.remaining].join(' | ') + ' |', '', '## Decisions', ''];
  for (const action of choice.shape.action.options) lines.push('- ' + action + ' ' + w.decisions.filter(d => d.action === action).length);
  lines.push('', 'Reviewed worker accuracy ' + (reviewed.length
    ? right + '/' + reviewed.length + ' (' + (right * 100 / reviewed.length).toFixed(1) + '%)' : 'unmeasured'),
  '', 'Latest observed token days left ' + (last?.tokenDaysLeft ?? 'unknown'), '',
  '## Corrections', '', 'M2 publication corrections ' + w.publicationCorrections.length, '');
  for (const c of w.publicationCorrections) {
    lines.push('- M2 ' + c.action + ' ' + c.digest + ' · ' + c.dependents + ' dependents queued');
  }
  for (const d of w.decisions.filter(r => ['merge', 'split', 'retract'].includes(r.action))) {
    const rows = w.impact.filter(c => c.receipt === d.digest);
    lines.push('- ' + d.action + ' ' + d.digest + ' · ' + rows.reduce((sum, r) => sum + r.count, 0) + ' dependents');
    for (const row of rows) lines.push('  - ' + row.kind + ' ' + row.count + ' · withdrawn or invalidated ' + row.withdrawn);
  }
  lines.push('', '## Compact storage', '', '| SAST day | Bytes | 8 MiB allowance |', '|---|---:|---|');
  if (w.days.length !== 7 || w.days.some((r, i) => Date.parse(r.day + 'T00:00:00+02:00') !== start + i * 86400000)) {
    throw Error('WEEK_INCOMPLETE');
  }
  for (const { day, bytes } of w.days) lines.push('| ' + day + ' | ' + bytes + ' | ' + (bytes <= 8388608 ? 'within' : 'over') + ' |');
  const output = lines.join('\n') + '\n';
  guard(output);
  return output;
}

function cli([command, out, ...args]: string[]) {
  const read = (i: number): unknown => JSON.parse(readFileSync(args[i], 'utf8'));
  const write = (v: unknown) => {
    guard(v);
    writeFileSync(out, typeof v === 'string' ? v : JSON.stringify(v, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  };
  switch (command) {
    case 'held': return write(heldItems(read(0), read(1), args[2]));
    case 'sheet': return write(reviewSheet(read(0), args[1] ? read(1) : []));
    case 'weekly': return write(weeklyReport(read(0), read(1)));
    case 'sign': {
      const stat = statSync(args[1]);
      if (!stat.isFile() || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) throw Error('PRIVATE_KEY_MODE');
      return write(signDecision(read(0), createPrivateKey(readFileSync(args[1]))));
    }
    case 'verify': {
      const pin = verifyDecision(read(0), createPublicKey(readFileSync(args[1])));
      return write("insert into entity_publication_internal.m4_approvals(digest) values ('" + pin + "') on conflict do nothing;\n");
    }
    default: throw Error('MODE');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { cli(process.argv.slice(2)); } catch {
    console.error('M4 review refused. Check inputs, signature, privacy, permissions and output path.');
    process.exitCode = 1;
  }
}
