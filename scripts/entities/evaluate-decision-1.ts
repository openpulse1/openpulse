// Phase 3.7 milestone 1, Task 6 Step 6: runs the golden cases through Decision-1 and measures them.
// plan mode builds every question and makes no call. apply mode needs DECISION_API_KEY and refuses
// to exceed its call cap. Output holds IDs, choices and metrics only, never passage text.
//   npx tsx scripts/entities/evaluate-decision-1.ts plan|apply <cases-dir> <records-dir> <out-dir>
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDecisionAssessor } from '../../lib/entities/decision-assessor';
import { createDecisionClient, type DecisionQuestion } from '../../lib/entities/decision-client';
import { gateIdentityProposal, gateMatterProposal, type Proposal } from '../../lib/entities/decision-gate';
import { identityMatchQuestion, relationshipStatedQuestion, sameMatterQuestion, type RelationshipType } from '../../lib/entities/decision-questions';
import { classifyMatterPair, type MatterRecord } from '../../lib/entities/matters';

const ENDPOINT = 'https://openpulse1-api-resource.services.ai.azure.com/providers/microsoft/v1/systemone';
const MAX_CALLS = 500;
const WINDOW = 1400;
type Row = Record<string, string>;
type Ref = { sourceIdentity: string; sourceRecordId: string; sourceSha256: string; span: { start: number; length: number } };
type IdentityCase = Ref & { id: string; surface: string; candidates: string[]; candidateEntityIds: Record<string, string>; expected: string };
type MatterSide = Ref & { summary: string };
type MatterCase = { id: string; a: MatterSide; b: MatterSide; expected: string };
type RelationshipCase = Ref & { id: string; subject: string; predicate: RelationshipType; object: string; expected: string };
type Built = { id: string; kind: Proposal['kind']; state: string; question: DecisionQuestion; expected: string; evidenceVersion: string;
  optionToEntity?: Record<string, string | null>; deterministicEntityId?: string | null; exactlyOne?: boolean;
  deterministic?: ReturnType<typeof classifyMatterPair> };

const [mode, casesDir, recordsDir, outDir] = process.argv.slice(2);
if (!['plan', 'apply'].includes(mode) || !casesDir || !recordsDir || !outDir) throw new Error('USAGE: plan|apply cases-dir records-dir out-dir');

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', '\\': '\\' };
const decode = (value: string) => value.replace(/\\([\s\S])/g, (_, c: string) => ESCAPES[c] ?? c);
function table(name: string): Map<string, Row> {
  const header = readFileSync(join(recordsDir, `${name}.header`), 'utf8');
  const columns = /\((.*)\) FROM/.exec(header)![1].split(',').map(column => column.trim());
  const rows = new Map<string, Row>();
  for (const line of readFileSync(join(recordsDir, `${name}.tsv`), 'utf8').split('\n')) {
    if (!line) continue;
    const fields = line.split('\t');
    rows.set(fields[columns.indexOf('id')], Object.fromEntries(columns.map((column, i) => [column, decode(fields[i])])));
  }
  return rows;
}
const articles = table('articles'), chunks = table('knowledge_chunks');
const entityRows = table('entities');
const read = <T>(file: string) => (JSON.parse(readFileSync(join(casesDir, file), 'utf8')) as { cases: T[] }).cases;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function source(ref: Ref) {
  const row = (ref.sourceIdentity === 'articles' ? articles : chunks).get(ref.sourceRecordId);
  if (!row) throw new Error(`RECORD_MISSING:${ref.sourceRecordId}`);
  if (sha(row.content) !== ref.sourceSha256) throw new Error(`RECORD_HASH_MISMATCH:${ref.sourceRecordId}`);
  const start = Math.max(0, ref.span.start - Math.floor((WINDOW - ref.span.length) / 2));
  return { row, passage: row.content.slice(start, start + WINDOW),
    date: (row.published_at === '\\N' ? '' : row.published_at).slice(0, 10) || 'unknown',
    publisher: row.source_name ?? row.source_domain ?? 'unknown' };
}
const roleOf = (entityId: string) => {
  const metadata = JSON.parse(entityRows.get(entityId)?.metadata || '{}') as { role?: string };
  return metadata.role ? [metadata.role] : [];
};
const words = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function deterministicMatch(item: IdentityCase): string | null {
  const surface = ` ${words(item.surface)} `;
  const named = item.candidates.filter(name => surface.includes(` ${words(name)} `));
  return named.length === 1 ? item.candidateEntityIds[named[0]] : null;
}
function matter(side: MatterSide, id: string): MatterRecord & { summary: string } {
  const { passage } = source(side);
  return { id, anchors: [], explicitReferences: [], participantIds: [], departments: [], topics: [],
    summary: `${side.summary}. Source passage: ${passage.slice(0, 1800)}` };
}

const built: Built[] = [];
for (const item of read<IdentityCase>('identity-cases.json')) {
  const { passage, date, publisher } = source(item);
  const candidates = item.candidates.map(name => ({ entityId: item.candidateEntityIds[name], name, roles: roleOf(item.candidateEntityIds[name]) }));
  const q = identityMatchQuestion({ surface: item.surface, passage, sourceDate: date, publisher }, candidates);
  const expectedId = item.candidateEntityIds[item.expected];
  const deterministicEntityId = deterministicMatch(item);
  built.push({ id: item.id, kind: 'identity', state: q.state, question: q.question, optionToEntity: q.optionToEntity,
    expected: expectedId ?? item.expected, deterministicEntityId, exactlyOne: deterministicEntityId !== null, evidenceVersion: sha(q.state) });
}
for (const item of read<MatterCase>('matter-cases.json')) {
  const a = matter(item.a, 'a'), b = matter(item.b, 'b');
  const q = sameMatterQuestion(a, b);
  built.push({ id: item.id, kind: 'matter', state: q.state, question: q.question, expected: item.expected,
    deterministic: classifyMatterPair(a, b), evidenceVersion: sha(q.state) });
}
for (const item of read<RelationshipCase>('relationship-cases.json')) {
  const q = relationshipStatedQuestion(source(item).passage, item.subject, item.predicate, item.object);
  built.push({ id: item.id, kind: 'relationship', state: q.state, question: q.question, expected: item.expected, evidenceVersion: sha(q.state) });
}
if (built.length > MAX_CALLS) throw new Error('CALL_CAP_EXCEEDED');
mkdirSync(outDir, { recursive: true });
const largest = Math.max(...built.map(item => Buffer.byteLength(item.state)));
console.log(`questions built: ${built.length}, largest state ${largest} bytes, call cap ${MAX_CALLS}`);
if (mode === 'plan') process.exit(0);

const apiKey = process.env.DECISION_API_KEY ?? '';
const client = createDecisionClient({ endpoint: ENDPOINT, deployment: process.env.DECISION_DEPLOYMENT ?? 'Decision-1', apiKey, timeoutMs: 15000 });
const assessor = createDecisionAssessor(client, { concurrency: 2, maxEntries: 1000 });
const percentile = (values: number[], p: number) => { const s = [...values].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null; };

async function main() {
  const results = await Promise.all(built.map(async item => {
    try {
      const answer = await assessor.assess(item.state, item.question, item.evidenceVersion);
      const ordered = Object.values(answer.probabilities).sort((x, y) => y - x);
      const proposal: Proposal = { kind: item.kind, choice: answer.choice, probability: answer.probabilities[answer.choice],
        margin: ordered[0] - (ordered[1] ?? 0), latencyMs: answer.latencyMs };
      const mapped = item.optionToEntity ? (item.optionToEntity[answer.choice] ?? answer.choice) : answer.choice;
      return { item, ok: true as const, proposal, mapped, correct: mapped === item.expected,
        tokens: answer.usage, probabilities: answer.probabilities };
    } catch (error) {
      return { item, ok: false as const, error: error instanceof Error ? error.message.slice(0, 60) : 'UNKNOWN' };
    }
  }));
  const rows = results.map(r => r.ok ? { id: r.item.id, kind: r.item.kind, expected: r.item.expected, choice: r.mapped, correct: r.correct,
    probability: r.proposal.probability, margin: r.proposal.margin, latencyMs: r.proposal.latencyMs, tokens: r.tokens,
    gate: r.item.kind === 'identity' ? gateIdentityProposal(r.proposal, { exactlyOneDeterministicMatch: r.item.exactlyOne ?? false, confirmingFact: true,
      deterministicEntityId: r.item.deterministicEntityId ?? null, optionToEntity: r.item.optionToEntity ?? {}, thresholds: { minProbability: 0.9, minMargin: 0.5 } }).outcome
      : r.item.kind === 'matter' ? gateMatterProposal(r.proposal, r.item.deterministic!) : null }
    : { id: r.item.id, kind: r.item.kind, expected: r.item.expected, error: r.error });
  const okRows = results.filter(r => r.ok);
  const summary: Record<string, unknown> = { calls: results.length, errors: results.length - okRows.length,
    errorCodes: Object.fromEntries([...new Set(results.flatMap(r => r.ok ? [] : [r.error]))].map(code => [code, results.filter(r => !r.ok && r.error === code).length])),
    latencyMs: { p50: percentile(okRows.map(r => r.proposal.latencyMs), 0.5), p95: percentile(okRows.map(r => r.proposal.latencyMs), 0.95) },
    tokens: { input: okRows.reduce((n, r) => n + r.tokens.input_tokens, 0), output: okRows.reduce((n, r) => n + r.tokens.output_tokens, 0) } };
  for (const kind of ['identity', 'matter', 'relationship'] as const) {
    const of = okRows.filter(r => r.item.kind === kind);
    summary[kind] = { answered: of.length, correct: of.filter(r => r.correct).length,
      wrong: of.filter(r => !r.correct).map(r => ({ id: r.item.id, expected: r.item.expected, choice: r.mapped, probability: r.proposal.probability, margin: r.proposal.margin })) };
  }
  // A wrong-person link is a confident choice of an entity that is not the expected answer.
  const identity = okRows.filter(r => r.item.kind === 'identity');
  const isPerson = (r: typeof identity[number]) => /^c\d+$/.test(r.proposal.choice);
  summary.thresholdGrid = [0.5, 0.7, 0.8, 0.9, 0.95].flatMap(minProbability => [0.3, 0.5, 0.7].map(minMargin => {
    const linked = identity.filter(r => isPerson(r) && r.proposal.probability >= minProbability && r.proposal.margin >= minMargin);
    return { minProbability, minMargin, links: linked.length, wrongPersonLinks: linked.filter(r => !r.correct).map(r => r.item.id) };
  }));
  const gated = rows.filter(row => 'gate' in row && row.gate === 'auto_link');
  summary.identityGate = { autoLinks: gated.length, wrongPersonLinks: gated.filter(row => 'correct' in row && !row.correct).map(row => row.id),
    outcomes: Object.fromEntries(['auto_link', 'review', 'unresolved'].map(o => [o, rows.filter(row => 'gate' in row && row.kind === 'identity' && row.gate === o).length])),
    note: 'confirmingFact is assumed true here, so this is the most permissive gate result; deterministic means the surface contains exactly one candidate full name' };
  const expectedAbstain = identity.filter(r => ['neither', 'insufficient_evidence'].includes(r.item.expected));
  summary.correctAbstentions = { expected: expectedAbstain.length, correct: expectedAbstain.filter(r => r.correct).length };
  summary.extraCorrectLinksOverDeterministic = identity.filter(r => r.correct && isPerson(r) && r.item.deterministicEntityId === null).map(r => r.item.id);
  writeFileSync(join(outDir, 'results.json'), JSON.stringify(rows, null, 1));
  writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 1));
  console.log(JSON.stringify(summary, null, 1));
}
void main();
