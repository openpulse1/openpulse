/** Opt-in public-evidence acceptance. Auth, tenant rows and session writes are
 * fixtures; knowledge reads and provider calls are real. This is candidate code,
 * never proof that the deployed app changed or production sessions persisted. */
import { createClient } from '@supabase/supabase-js';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { beforeAll, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { makeSupabase } from './agent-eval/harness';
import programmeConditions from './fixtures/manifesto-programme-conditions.json';
const h = vi.hoisted(() => ({ db: null as unknown, sessions: new Map<string, Array<{ role: string; content: string }>>() }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.db }));
vi.mock('@/lib/auth/get-client', () => ({ getCurrentClientOrThrow: async () => ({ id: 'acceptance-fixture', userId: 'acceptance-fixture', plan: 'tier2' }), handleAuthError: () => new Response('denied', { status: 401 }) }));
vi.mock('@/lib/redis/paid-usage-guard', () => ({ acquirePaidUsage: async () => ({ ok: true, token: 'acceptance-fixture' }), releasePaidUsage: async () => {} }));
vi.mock('@/lib/ai/agent-context', async original => ({
  ...await original<typeof import('@/lib/ai/agent-context')>(),
  appendAgentSession: async (tenant: string, session: string, exchange: Array<{ role: string; content: string }>) => {
    const key = `${tenant}|${session}`; h.sessions.set(key, [...h.sessions.get(key) ?? [], ...exchange]);
    return { ok: true, stored: 2, created: false, duplicate: false };
  }, updateClientPreferences: async () => {},
}));
vi.mock('@/lib/ai/agent-data-lifecycle', () => ({ persistGroundedMemories: async () => {} }));
import { POST } from '@/app/api/agent/chat/route';
import { captureAgentRequest } from '@/lib/ai/agent-capture';
import type { QualificationRepair } from '@/lib/ai/manifesto-qualification';

const enabled = process.env.PULSE_LEAD_LIVE_ACCEPTANCE === '1';
const out = process.env.PULSE_LEAD_ACCEPTANCE_OUT ?? '';

type AnswerCheck = { maxWords: number; maxPointWords?: number; required?: string[]; forbidden?: string[];
  conditional?: Array<{ if: string; then: string[]; scope: 'answer' | 'paragraph' }> };
type Case = { id: string; messages: string[]; expectSource?: string; anchor?: string;
  answerMode?: 'source-quotation'; answerModes?: Array<'generated' | 'catalogue' | 'source-quotation'>; historyMode?: 'browser';
  answerChecks?: AnswerCheck[] };
type CorpusRow = { id: string; source_title: string; document_type: string; chunk_index: number; content: string };
type ChunkBinding = Omit<CorpusRow, 'content'> & { sha256: string };
type Plan = {
  questions: Case[];
  reviewed_manifesto_cases: Array<{ id: string; query: string; expectSource: string; anchor: string; answerChecks?: AnswerCheck[] }>;
  chunk_bindings: ChunkBinding[];
  candidate_files: Record<string, string>;
};
const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const providerWasCalled = (input: unknown, generation: unknown) => Boolean(input || generation);
function corpusBindings(rows: CorpusRow[]): ChunkBinding[] {
  if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error('DUPLICATE_CORPUS_ID');
  return rows.map(row => ({ id: row.id, source_title: row.source_title, document_type: row.document_type,
    chunk_index: row.chunk_index, sha256: sha256(row.content) }))
    .sort((a, b) => a.id.localeCompare(b.id));
}
function assertCorpusMatches(expected: ChunkBinding[], rows: CorpusRow[]) {
  const sorted = expected.map(row => ({ id: row.id, source_title: row.source_title, document_type: row.document_type,
    chunk_index: row.chunk_index, sha256: row.sha256 })).sort((a, b) => a.id.localeCompare(b.id));
  if (JSON.stringify(sorted) !== JSON.stringify(corpusBindings(rows))) throw new Error('FROZEN_CORPUS_DRIFT');
}
function assertFreshCases(cases: Case[], exists: (name: string) => boolean) {
  const ids = new Set<string>();
  for (const c of cases) {
    if (!/^[A-Z0-9_-]+$/.test(c.id) || ids.has(c.id) || !c.messages.length) throw new Error('INVALID_CASE_PLAN');
    ids.add(c.id);
    if (c.answerChecks && c.answerChecks.length !== c.messages.length) throw new Error('INVALID_ANSWER_CHECK_PLAN');
    for (const check of c.answerChecks ?? []) {
      if (!Number.isInteger(check.maxWords) || check.maxWords < 1
        || (check.maxPointWords !== undefined && (!Number.isInteger(check.maxPointWords) || check.maxPointWords < 1))) throw new Error('INVALID_ANSWER_CHECK_PLAN');
      for (const pattern of [...check.required ?? [], ...check.forbidden ?? [],
        ...check.conditional?.flatMap(rule => [rule.if, ...rule.then]) ?? []]) {
        if (!pattern.trim() || new RegExp(pattern, 'i').source === '(?:)') throw new Error('INVALID_ANSWER_CHECK_PLAN');
      }
      if (check.conditional?.some(rule => !['answer', 'paragraph'].includes(rule.scope))) throw new Error('INVALID_ANSWER_CHECK_PLAN');
    }
    for (let turn = 0; turn < c.messages.length; turn += 1) {
      if (exists(`${c.id}-${turn}.json`)) throw new Error('ACCEPTANCE_CAPTURE_ALREADY_EXISTS');
    }
  }
}
function comparisonPoints(answer: string): string[] {
  const points: string[] = []; let current = '';
  for (const line of answer.split('\n')) {
    if (line.startsWith('- ') || !line.trim()) {
      if (current) points.push(current);
      current = line.startsWith('- ') ? line : '';
    } else if (current) current += ` ${line}`;
  }
  if (current) points.push(current);
  return points;
}
function answerViolations(answer: string, check: AnswerCheck | undefined): string[] {
  if (!check) return [];
  const violations: string[] = [];
  if (answer.trim().split(/\s+/).length > check.maxWords) violations.push('word-limit');
  if (check.maxPointWords !== undefined) {
    for (const point of comparisonPoints(answer)) {
      if (point.trim().split(/\s+/).length > check.maxPointWords) violations.push('point-word-limit');
    }
  }
  for (const pattern of check.required ?? []) {
    if (!new RegExp(pattern, 'i').test(answer)) violations.push(`required:${pattern}`);
  }
  for (const pattern of check.forbidden ?? []) {
    if (new RegExp(pattern, 'i').test(answer)) violations.push(`forbidden:${pattern}`);
  }
  for (const rule of check.conditional ?? []) {
    const scopes = rule.scope === 'paragraph' ? answer.split(/\n\s*\n|\n(?=- )/) : [answer];
    for (const scope of scopes) {
      if (new RegExp(rule.if, 'i').test(scope)) {
        for (const pattern of rule.then) {
          if (!new RegExp(pattern, 'i').test(scope)) violations.push(`condition:${rule.if}:${pattern}`);
        }
      }
    }
  }
  return violations;
}
function assertCandidateFiles(files: Record<string, string>) {
  if (!Object.keys(files).length) throw new Error('CANDIDATE_BINDINGS_REQUIRED');
  for (const [path, hash] of Object.entries(files)) {
    if (path.startsWith('/') || path.split('/').includes('..') || !/\.(?:ts|tsx|json)$/.test(path)) throw new Error('INVALID_CANDIDATE_PATH');
    if (sha256(readFileSync(path)) !== hash) throw new Error(`CANDIDATE_CODE_DRIFT: ${path}`);
  }
}
function assertAnswerCompletion(
  result: { status: number; answer: string; events: Array<{ type: string }> },
  generation: { text: string; model: string; tokensUsed: number } | undefined,
  expectsGeneration: boolean,
) {
  if (result.status !== 200 || !result.answer.trim()
    || result.events.filter(event => event.type === 'done').length !== 1) {
    throw new Error('ACCEPTANCE_INCOMPLETE_RESPONSE');
  }
  // The route catches provider failures and sends an HTTP 200 error message.
  // Delivered input anchors and a done event do not prove generation succeeded.
  if (expectsGeneration && (!generation?.text.trim() || !generation.model)) {
    throw new Error('ACCEPTANCE_GENERATION_MISSING');
  }
  if (!expectsGeneration && generation) throw new Error('ACCEPTANCE_UNEXPECTED_GENERATION');
}
function assertSourceQuotation(answer: string, quote: { answer: string; amount: string; quote: string;
  chunk_id: string; delivered_sha256: string; start: number; end: number; provider_called: boolean } | undefined,
  delivery: { chunks: Array<{ chunk_id?: string; text: string }> } | undefined) {
  const chunk = delivery?.chunks.find(c => c.chunk_id === quote?.chunk_id);
  if (!quote || !chunk || quote.provider_called !== false || quote.answer !== answer
    || !Number.isInteger(quote.start) || !Number.isInteger(quote.end) || quote.start < 0 || quote.end <= quote.start || quote.end > chunk.text.length
    || chunk.text.slice(quote.start, quote.end) !== quote.quote || sha256(chunk.text) !== quote.delivered_sha256
    || !quote.quote.includes(quote.amount) || !answer.startsWith(`${quote.amount}.`) || !answer.includes(quote.quote)) {
    throw new Error('ACCEPTANCE_SOURCE_QUOTATION_INVALID');
  }
}
function assertQualificationRendering(answer: string,
  rendering: { answer: string; repairs: QualificationRepair[]; unresolved: boolean } | undefined,
  delivery: { chunks: Array<{ document_name: string; chunk_id?: string; text: string }> } | undefined) {
  if (!rendering) return;
  if (rendering.unresolved || rendering.answer !== answer) throw new Error('ACCEPTANCE_QUALIFICATION_UNRESOLVED');
  for (const repair of rendering.repairs) {
    const chunk = delivery?.chunks.find(c => c.chunk_id === repair.chunk_id && c.document_name === repair.source);
    const year = /\b20\d\d\b/.exec(repair.source);
    const party = year ? repair.source.slice(0, year.index).trim() : '';
    if (!chunk || !year || !party || sha256(chunk.text) !== repair.delivered_sha256 || !repair.segments.length
      || repair.offset_basis !== 'UTF-16 code units in delivered text'
      || !Number.isInteger(repair.clause_start) || !Number.isInteger(repair.clause_end)
      || repair.clause_start < 0 || repair.clause_end > chunk.text.length || repair.clause_end <= repair.clause_start) {
      throw new Error('ACCEPTANCE_QUALIFICATION_PROVENANCE_INVALID');
    }
    const escapedParty = party.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const footer = new RegExp(`^${escapedParty} Manifesto\\s*\\|\\s*${year[0]} Local Government Elections?\\s+\\d+$`);
    let cursor = repair.clause_start;
    for (const segment of repair.segments) {
      if (!Number.isInteger(segment.start) || !Number.isInteger(segment.end) || segment.start < cursor
        || segment.end <= segment.start || segment.end > repair.clause_end
        || chunk.text.slice(segment.start, segment.end) !== segment.text) throw new Error('ACCEPTANCE_QUALIFICATION_PROVENANCE_INVALID');
      const gap = chunk.text.slice(cursor, segment.start).trim();
      if (gap && !footer.test(gap)) throw new Error('ACCEPTANCE_QUALIFICATION_OMISSION_INVALID');
      cursor = segment.end;
    }
    const lastGap = chunk.text.slice(cursor, repair.clause_end).trim();
    if (lastGap && !footer.test(lastGap)) throw new Error('ACCEPTANCE_QUALIFICATION_OMISSION_INVALID');
    const quoted = `“${repair.segments.map(s => s.text).join(' […] ')}”`;
    if (!repair.rendered.endsWith(quoted) || !answer.includes(repair.rendered)
      || !(repair.rendered.startsWith('The manifesto states: ') || new RegExp(`^- ${escapedParty}(?:\\s|:)`).test(repair.rendered))) {
      throw new Error('ACCEPTANCE_QUALIFICATION_PROVENANCE_INVALID');
    }
  }
}
let publicDb: ReturnType<typeof createClient>;
let plan: Plan;
let planBytes: Buffer;

beforeAll(async () => {
  if (!enabled) return;
  if (!out) throw new Error('PULSE_LEAD_ACCEPTANCE_OUT_REQUIRED');
  planBytes = readFileSync(`${out}/plan.json`);
  plan = JSON.parse(planBytes.toString()) as Plan;
  assertCandidateFiles(plan.candidate_files);
  assertFreshCases([...plan.reviewed_manifesto_cases.map(c => ({ ...c, messages: [c.query] })), ...plan.questions], name => existsSync(`${out}/${name}`));
  if (existsSync(`${out}/run-start.json`)) throw new Error('ACCEPTANCE_RUN_ALREADY_STARTED');
  process.loadEnvFile('.env.local');
  publicDb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
  const rows: CorpusRow[] = [];
  let complete = false;
  for (let page = 0; page < 20; page += 1) {
    const { data, error } = await publicDb.from('knowledge_chunks').select('id,source_title,document_type,chunk_index,content')
      .order('id').range(page * 1000, (page + 1) * 1000 - 1).abortSignal(AbortSignal.timeout(10_000));
    if (error || !Array.isArray(data)) throw new Error('ACCEPTANCE_PUBLIC_READ_FAILED');
    rows.push(...data as CorpusRow[]);
    if (data.length < 1000) { complete = true; break; }
  }
  if (!complete) throw new Error('ACCEPTANCE_PUBLIC_READ_INCOMPLETE');
  assertCorpusMatches(plan.chunk_bindings, rows);
  writeFileSync(`${out}/run-start.json`, JSON.stringify({ plan_sha256: sha256(planBytes), started_at: new Date().toISOString(),
    mode: 'candidate-live-data', production_writes: false, tenant_auth: 'fixture', persistence: 'fixture-readback' }, null, 2), { flag: 'wx', mode: 0o600 });

  const fixture = makeSupabase({ articles: [], clientId: 'acceptance-fixture' }).client;
  h.db = { ...fixture, from(table: string) {
    if (table === 'knowledge_chunks') return publicDb.from(table);
    if (table === 'agent_sessions') {
      const filters: Record<string, string> = {};
      const q = { select: () => q, eq: (k: string, v: string) => { filters[k] = v; return q; }, abortSignal: () => q,
        maybeSingle: async () => ({ data: { messages: h.sessions.get(`${filters.client_id}|${filters.session_id}`) ?? [] }, error: null }) };
      return q;
    }
    return fixture.from(table);
  } };
}, 60_000);

it.skipIf(!enabled)('captures frozen public-source cases through retrieval, generation and SSE', async () => {
  const bytes = planBytes;
  const cases: Case[] = [...plan.reviewed_manifesto_cases.map(c => ({ ...c, messages: [c.query] })), ...plan.questions];
  const summary: unknown[] = [];
  const qualityFailures: Array<{ id: string; turn: number; violations: string[] }> = [];
  for (const c of cases) {
    h.sessions.clear();
    const browserHistory: Array<{ role: string; content: string }> = [];
    for (let turn = 0; turn < c.messages.length; turn += 1) {
      const message = c.messages[turn];
      const begun = Date.now();
      const path = `${out}/${c.id}-${turn}.json`;
      writeFileSync(path, JSON.stringify({ id: c.id, turn, state: 'started', plan_sha256: sha256(bytes) }), { flag: 'wx', mode: 0o600 });
      appendFileSync(`${out}/journal.jsonl`, JSON.stringify({ id: c.id, turn, state: 'started', at: new Date().toISOString() }) + '\n', { mode: 0o600 });
      const capture = await captureAgentRequest(async () => {
        const response = await POST(new NextRequest('https://candidate.invalid/api/agent/chat', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ message, ...(c.historyMode === 'browser'
            ? { conversation_history: browserHistory } : { session_id: c.id }) }),
        }));
        const stream = await response.text();
        const events = stream.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
        const answer = events.filter(e => e.type === 'text').map(e => e.text).join('');
        return { status: response.status, answer, events, stream };
      });
      const generation = capture.events.find(e => e.stage === 'generation-output')?.data as { text: string; model: string; tokensUsed: number } | undefined;
      const input = capture.events.find(e => e.stage === 'generation-input')?.data as { system: string } | undefined;
      const quotation = capture.events.find(e => e.stage === 'source-quotation-answer')?.data as
        Parameters<typeof assertSourceQuotation>[1] & { source: string } | undefined;
      const delivery = capture.events.find(e => e.stage === 'document-delivery')?.data as Parameters<typeof assertSourceQuotation>[2];
      const deliveredText = input?.system ?? (quotation ? delivery?.chunks.map(chunk => chunk.text).join('\n') : undefined);
      const record = { id: c.id, turn, message, mode: 'candidate-live-data', plan_sha256: createHash('sha256').update(bytes).digest('hex'),
        tenant_auth: 'fixture', persistence: c.historyMode === 'browser' ? 'browser-history-fixture' : 'fixture-readback', provider_mocked: false,
        duration_ms: Date.now() - begun, cost_usd: null, provider_called: providerWasCalled(input, generation),
        generation_completed: Boolean(generation), model: generation?.model ?? null,
        total_generation_tokens: generation?.tokensUsed ?? (quotation ? 0 : null), ...capture,
        stored_fixture_history: h.sessions.get(`acceptance-fixture|${c.id}`),
        sourceDelivered: c.expectSource ? input?.system.includes(c.expectSource) || quotation?.source === c.expectSource : null,
        anchorDelivered: c.anchor ? deliveredText?.toLowerCase().replace(/\s+/g, ' ').includes(c.anchor.toLowerCase().replace(/\s+/g, ' ')) ?? false : null,
      };
      writeFileSync(path, JSON.stringify({ state: 'completed', ...record }, null, 2), { mode: 0o600 });
      appendFileSync(`${out}/journal.jsonl`, JSON.stringify({ id: c.id, turn, state: 'completed', at: new Date().toISOString() }) + '\n', { mode: 0o600 });
      const violations = answerViolations(record.result.answer, c.answerChecks?.[turn]);
      if (violations.length) qualityFailures.push({ id: c.id, turn, violations });
      summary.push({ id: c.id, turn, status: record.result.status, sourceDelivered: record.sourceDelivered, anchorDelivered: record.anchorDelivered,
        answerChecksPlanned: Boolean(c.answerChecks?.[turn]), answerCheckViolations: violations });
      writeFileSync(`${out}/summary.json`, JSON.stringify(summary, null, 2), { mode: 0o600 });
      const expectedMode = c.answerModes?.[turn] ?? c.answerMode;
      const catalogue = expectedMode === 'catalogue';
      assertAnswerCompletion(record.result, generation, !['CAT2026', 'ABSENT_EDITION'].includes(c.id) && !catalogue && expectedMode !== 'source-quotation');
      if (expectedMode === 'source-quotation') assertSourceQuotation(record.result.answer, quotation, delivery);
      else expect(quotation, `${c.id}:unplanned-source-quotation`).toBeUndefined();
      assertQualificationRendering(record.result.answer,
        capture.events.find(e => e.stage === 'manifesto-qualification-rendering')?.data as Parameters<typeof assertQualificationRendering>[1],
        capture.events.find(e => e.stage === 'document-delivery')?.data as Parameters<typeof assertQualificationRendering>[2]);
      expect(record.result.status, `${c.id}:${turn}`).toBe(200);
      if (c.expectSource) expect(record.sourceDelivered, `${c.id}:source`).toBe(true);
      if (c.anchor) expect(record.anchorDelivered, `${c.id}:anchor`).toBe(true);
      expect(record.result.events.filter(e => e.type === 'done')).toHaveLength(1);
      if (c.historyMode !== 'browser') expect(record.stored_fixture_history).toHaveLength((turn + 1) * 2);
      browserHistory.push({ role: 'user', content: message }, { role: 'assistant', content: record.result.answer });
      const retrieved = capture.events.find(e => e.stage === 'knowledge-retrieval')?.data as { results: Array<{ id: string; sha256: string }> } | undefined;
      for (const row of retrieved?.results ?? []) {
        expect(plan.chunk_bindings.find(binding => binding.id === row.id)?.sha256, `${c.id}:frozen-chunk:${row.id}`).toBe(row.sha256);
      }
    }
  }
  // Finish the frozen batch without retries, retaining every failure before reporting it.
  expect(qualityFailures, 'planned-answer-qualification-checks').toEqual([]);
}, 2_700_000);


it('refuses repeated or colliding case captures before a provider call', () => {
  const cases = [{ id: 'CASE', messages: ['first', 'second'] }];
  expect(() => assertFreshCases(cases, name => name === 'CASE-1.json')).toThrow('ACCEPTANCE_CAPTURE_ALREADY_EXISTS');
  expect(() => assertFreshCases([...cases, ...cases], () => false)).toThrow('INVALID_CASE_PLAN');
  expect(() => assertFreshCases([{ id: '../secret', messages: ['first'] }], () => false)).toThrow('INVALID_CASE_PLAN');
});
it('refuses changed text, identities, or an incomplete frozen corpus', () => {
  const row = { id: 'one', source_title: 'Public report', document_type: 'report', chunk_index: 0, content: 'Reviewed public passage.' };
  const binding = corpusBindings([row]);
  assertCorpusMatches(binding, [row]);
  for (const changed of [[], [{ ...row, content: 'Changed' }], [{ ...row, source_title: 'Wrong party' }]]) {
    expect(() => assertCorpusMatches(binding, changed)).toThrow('FROZEN_CORPUS_DRIFT');
  }
  expect(() => corpusBindings([row, row])).toThrow('DUPLICATE_CORPUS_ID');
});
it('refuses code drift and paths outside the candidate before reading credentials', () => {
  expect(() => assertCandidateFiles({})).toThrow('CANDIDATE_BINDINGS_REQUIRED');
  expect(() => assertCandidateFiles({ '../.env.local': '0'.repeat(64) })).toThrow('INVALID_CANDIDATE_PATH');
  expect(() => assertCandidateFiles({ 'lib/ai/agent-request-scope.ts': '0'.repeat(64) })).toThrow('CANDIDATE_CODE_DRIFT');
});

it('rejects a provider failure delivered as a successful SSE response', () => {
  const result = { status: 200, answer: "I'm having trouble accessing the data right now. Please try again.",
    events: [{ type: 'text' }, { type: 'done' }] };
  expect(() => assertAnswerCompletion(result, undefined, true)).toThrow('ACCEPTANCE_GENERATION_MISSING');
});
it('records a generation attempt even when no answer output was captured', () => {
  expect(providerWasCalled({ system: 'Delivered input' }, undefined)).toBe(true);
  expect(providerWasCalled(undefined, { text: 'Completed output' })).toBe(true);
  expect(providerWasCalled(undefined, undefined)).toBe(false);
});
it('distinguishes generated answers from the planned deterministic cases', () => {
  const result = { status: 200, answer: 'A completed answer.', events: [{ type: 'text' }, { type: 'done' }] };
  const generation = { text: result.answer, model: 'test-provider', tokensUsed: 10 };
  expect(() => assertAnswerCompletion(result, generation, true)).not.toThrow();
  expect(() => assertAnswerCompletion(result, undefined, false)).not.toThrow();
  expect(() => assertAnswerCompletion(result, generation, false)).toThrow('ACCEPTANCE_UNEXPECTED_GENERATION');
  expect(() => assertAnswerCompletion({ ...result, events: [] }, generation, true)).toThrow('ACCEPTANCE_INCOMPLETE_RESPONSE');
});
it('rejects quotations without exact delivered text and provenance independently of generation', () => {
  const text = 'The delivered source states payments of R20 million.';
  const quote = { answer: `R20 million.\n${text}`, amount: 'R20 million', quote: text, chunk_id: 'one',
    delivered_sha256: sha256(text), start: 0, end: text.length, provider_called: false };
  const delivery = { chunks: [{ chunk_id: 'one', text }] };
  expect(() => assertSourceQuotation(quote.answer, quote, delivery)).not.toThrow();
  for (const changed of [{ ...quote, start: 1 }, { ...quote, delivered_sha256: '0'.repeat(64) },
    { ...quote, quote: 'Fabricated text' }, { ...quote, provider_called: true }, { ...quote, amount: 'R30 million' }]) {
    expect(() => assertSourceQuotation(quote.answer, changed, delivery)).toThrow('ACCEPTANCE_SOURCE_QUOTATION_INVALID');
  }
  expect(() => assertSourceQuotation(quote.answer, quote, { chunks: [] })).toThrow('ACCEPTANCE_SOURCE_QUOTATION_INVALID');
});

it('detects omitted conditions in the affected paragraph and unqualified funding totals', () => {
  const check: AnswerCheck = { maxWords: 180, conditional: [{ if: 'National Water Act', then: ['where applicable'], scope: 'paragraph' }] };
  expect(answerViolations('- ACDP: criminal liability under the National Water Act.\n\n- Other party: where applicable.', check)).not.toEqual([]);
  expect(answerViolations('- ACDP: officials are, where applicable, criminally liable under the National Water Act.', check)).toEqual([]);
  const funding: AnswerCheck = { maxWords: 180, required: ['excludes loans', 'noncompliance'] };
  expect(answerViolations('Public and private funding amounts; noncompliance limits.', funding)).toEqual(['required:excludes loans']);
  expect(answerViolations('Private funding excludes loans; accounting cannot capture all noncompliance.', funding)).toEqual([]);
});
it('detects excessive or unrequested recommendation background without a paid call', () => {
  const check: AnswerCheck = { maxWords: 20, forbidden: ['raising fee|never paid|board approval'] };
  expect(answerViolations('Investigate with a view to possible prosecution. The invoice was never paid.', check)).toEqual(['forbidden:raising fee|never paid|board approval']);
  expect(answerViolations('A recommendation. '.repeat(15), check)).toEqual(['word-limit']);
  expect(answerViolations('Investigate as necessary with a view to possible prosecution.', check)).toEqual([]);
});
it('rejects the observed quotation that loses its funding programme identity', () => {
  const fixture = programmeConditions.find(f => f.case === 'DA_TREASURY_CONDITIONS-0')!;
  const check: AnswerCheck = { maxWords: 300, conditional: [{
    if: 'Under this programme|proper revenue management|clear reinvestment into infrastructure',
    then: ['MTSP|Metro Trading Services Program'], scope: 'paragraph',
  }] };
  expect(answerViolations(fixture.answer, check)).toEqual([]);
  expect(answerViolations(fixture.bad_rendered_answer, check)).toHaveLength(1);
});
it('refuses incomplete quality labels before reading credentials or making paid calls', () => {
  expect(() => assertFreshCases([{ id: 'CASE', messages: ['one', 'two'], answerChecks: [{ maxWords: 180 }] }], () => false)).toThrow('INVALID_ANSWER_CHECK_PLAN');
  expect(() => assertFreshCases([{ id: 'CASE', messages: ['one'], answerChecks: [{ maxWords: 0 }] }], () => false)).toThrow('INVALID_ANSWER_CHECK_PLAN');
});
it('independently checks quotation offsets, source identity and every omitted footer byte', () => {
  const text = 'Officials are, where applicable, liable under the Act.';
  const quoted = `“${text}”`; const rendered = `- Party: ${quoted}`;
  const repair: QualificationRepair = { source: 'Party 2026 Local Government Elections Manifesto', chunk_id: 'one',
    delivered_sha256: sha256(text), replaced: 'Unqualified draft', rendered, clause_start: 0, clause_end: text.length,
    offset_basis: 'UTF-16 code units in delivered text', segments: [{ start: 0, end: text.length, text }] };
  const delivery = { chunks: [{ document_name: repair.source, chunk_id: 'one', text }] };
  const rendering = { answer: rendered, repairs: [repair], unresolved: false };
  expect(() => assertQualificationRendering(rendered, rendering, delivery)).not.toThrow();
  const withoutCondition = { ...repair, rendered: '- Party: “Officials are, […] liable under the Act.”',
    segments: [{ start: 0, end: 14, text: text.slice(0, 14) }, { start: 32, end: text.length, text: text.slice(32) }] };
  expect(() => assertQualificationRendering(withoutCondition.rendered, { ...rendering, answer: withoutCondition.rendered, repairs: [withoutCondition] }, delivery)).toThrow('ACCEPTANCE_QUALIFICATION_OMISSION_INVALID');
  expect(() => assertQualificationRendering(rendered, rendering, { chunks: [{ ...delivery.chunks[0], document_name: 'Other Party 2026 Local Government Elections Manifesto' }] })).toThrow('ACCEPTANCE_QUALIFICATION_PROVENANCE_INVALID');
  expect(() => assertQualificationRendering(rendered, { ...rendering, unresolved: true }, delivery)).toThrow('ACCEPTANCE_QUALIFICATION_UNRESOLVED');
});


it('checks each comparison point including its label, independently of the whole-answer limit', () => {
  const check: AnswerCheck = { maxWords: 650, maxPointWords: 55 };
  const answer = `- BOSA (2026): ${'supported '.repeat(56).trim()}`;
  expect(answerViolations(answer, check)).toEqual(['point-word-limit']);
  expect(answerViolations(answer.replace('supported supported', 'supported\n  supported'), check)).toEqual(['point-word-limit']);
  expect(answerViolations('- BOSA (2026): A complete supported commitment.', check)).toEqual([]);
  expect(() => assertFreshCases([{ id: 'CASE', messages: ['one'], answerChecks: [{ maxWords: 650, maxPointWords: 0 }] }], () => false)).toThrow('INVALID_ANSWER_CHECK_PLAN');
});
