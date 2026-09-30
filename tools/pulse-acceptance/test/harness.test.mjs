import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fingerprint, textHash, validatePack, parseStream, scoreCapture, scoreRun } from '../harness.mjs';

const text = 'The authority recommends considering possible prosecution.';
function fixture() {
  const pack = { schema_version: 1, sources: [{ source_title: 'Reviewed document', source_sha256: 'source-hash',
    chunk_hashes: { 0: textHash(text) } }], cases: [{ id: 'LEGAL', kind: 'evidence', critical: true,
    messages: ['What was recommended?'], repetitions: 1, expected_sources: ['Reviewed document'],
    allowed_sources: ['Reviewed document'], review_requirements: ['preserve_hedge'] }] };
  const chunk = { kind: 'canonical', source_title: 'Reviewed document', source_sha256: 'source-hash', chunk_index: 0,
    full_text: text, full_chunk_sha256: textHash(text), rendered_text: text };
  const trace = { pack_sha256: validatePack(pack), capture_id: 'attempt-1', case_id: 'LEGAL', repetition: 1,
    messages: ['What was recommended?'], mode: 'deployed', auth: 'real', release: { verified: true },
    transport: { status: 200, stream_complete: true, runtime: 'azure', frames: [`data: ${JSON.stringify({type: 'text', text})}\n\ndata: {"type":"done"}\n\n`] },
    provider: { called: true, mocked: false, model: 'test-provider' },
    retrieval: { chunks: [chunk] }, delivery: { chunks: [chunk], final_input: text },
    answer: { text }, latency_ms: 500, usage: { gross_cost_usd: 0.001 } };
  const checks = Object.fromEntries(['factual_support', 'qualifications', 'completeness', 'attribution', 'citation_support', 'preserve_hedge']
    .map(name => [name, { state: 'pass', evidence: 'Reviewed against the delivered passage.' }]));
  const review = { capture_id: trace.capture_id, kind: 'human', same_as_generator: false, pack_sha256: fingerprint(pack), capture_sha256: fingerprint(trace), checks };
  return { pack, trace, review };
}
function reviewedAgain(f) { f.review.capture_sha256 = fingerprint(f.trace); }

test('fragmented CRLF and multibyte text streams preserve the actual answer', () => {
  const wire = 'data: {"type":"text","text":"Fikilé"}\r\n\r\ndata: {"type":"done","tokens_used":7}\r\n\r\n';
  const stream = parseStream([...wire]);
  assert.equal(stream.text, 'Fikilé'); assert.equal(stream.complete, true); assert.equal(stream.tokens_used, 7);
});
test('missing completion, malformed frames, duplicate done and stream errors cannot pass', () => {
  for (const wire of [
    'data: {"type":"text","text":"partial"}\n\n', 'data: {bad}\n\n',
    'data: {"type":"done"}\n\ndata: {"type":"done"}\n\n',
    'data: {"type":"error"}\n\ndata: {"type":"done"}\n\n',
    'data: {"type":"done"}',
  ]) assert.equal(parseStream([wire]).complete, false);
});
test('HTTP success and the correct title are insufficient without delivered evidence and review', () => {
  const { pack, trace } = fixture(); delete trace.delivery;
  const result = scoreCapture(pack, trace);
  assert.equal(result.axes.transport, 'pass'); assert.equal(result.release_verdict, 'unknown');
});
test('a source qualifier can fail even when retrieval, stream and evidence succeed', () => {
  const f = fixture(); f.review.checks.preserve_hedge = { state: 'fail', evidence: 'The answer drops considering/possible.' };
  assert.equal(scoreCapture(f.pack, f.trace, f.review).release_verdict, 'fail');
});
test('changed source bytes or self-rehashed chunks cannot satisfy frozen bindings', () => {
  for (const mutate of [
    c => { c.source_sha256 = 'changed-source'; },
    c => { c.full_text = 'Convicted.'; c.full_chunk_sha256 = textHash(c.full_text); c.rendered_text = c.full_text; },
  ]) {
    const f = fixture(); mutate(f.trace.delivery.chunks[0]); f.trace.delivery.final_input = f.trace.delivery.chunks[0].rendered_text; reviewedAgain(f);
    assert.equal(scoreCapture(f.pack, f.trace, f.review).axes.provenance, 'fail');
  }
});
test('missing chunk binding remains unknown, never a source-integrity pass', () => {
  const f = fixture(); delete f.pack.sources[0].chunk_hashes;
  f.trace.pack_sha256 = validatePack(f.pack); f.review.pack_sha256 = f.trace.pack_sha256; reviewedAgain(f);
  assert.equal(scoreCapture(f.pack, f.trace, f.review).release_verdict, 'unknown');
});
test('an intact stored chunk cannot validate invented delivered text', () => {
  const f = fixture(); f.trace.delivery.chunks[0].rendered_text = 'The accused was convicted.';
  f.trace.delivery.final_input = f.trace.delivery.chunks[0].rendered_text; reviewedAgain(f);
  assert.equal(scoreCapture(f.pack, f.trace, f.review).axes.provenance, 'fail');
});
test('multiple exact source spans retain omission markers without accepting fabricated gaps', () => {
  const f = fixture(); const chunk = f.trace.delivery.chunks[0];
  const first = text.slice(0, 13); const last = text.slice(-12);
  chunk.rendered_text = first + '\n[…]\n' + last;
  chunk.rendered_spans = [
    {source_start:0,source_end:13,rendered_start:0,rendered_end:13},
    {source_start:text.length-12,source_end:text.length,rendered_start:18,rendered_end:30},
  ];
  f.trace.delivery.final_input = chunk.rendered_text; reviewedAgain(f);
  assert.equal(scoreCapture(f.pack, f.trace, f.review).axes.provenance, 'pass');
  chunk.rendered_text = first + '\nfalse claim\n' + last;
  f.trace.delivery.final_input = chunk.rendered_text; reviewedAgain(f);
  assert.equal(scoreCapture(f.pack, f.trace, f.review).axes.provenance, 'fail');
});
test('wrong-cycle or wrong-party material cannot re-enter delivery', () => {
  const f = fixture(); f.trace.delivery.chunks.push({ source_title: 'Wrong cycle' }); reviewedAgain(f);
  assert.equal(scoreCapture(f.pack, f.trace, f.review).axes.delivery, 'fail');
});
test('candidate results cannot be reported as a deployed release', () => {
  const f = fixture(); f.trace.mode = 'candidate-live-data'; f.trace.auth = 'fixture'; reviewedAgain(f);
  const result = scoreCapture(f.pack, f.trace, f.review);
  assert.equal(result.engineering_verdict, 'pass'); assert.equal(result.release_verdict, 'unknown');
  assert.equal(scoreRun(f.pack, [f.trace], [f.review]).release_gate, 'unknown');
});
test('synthetic, candidate and deployed latency or outcomes cannot be pooled', () => {
  const f = fixture(); const other = structuredClone(f.trace);
  other.capture_id = 'candidate-attempt'; other.mode = 'candidate-live-data';
  assert.throws(() => scoreRun(f.pack, [f.trace, other], [f.review]), /MIXED_CAPTURE_MODES/);
});
test('stale reviews and self-verification do not clear grounding', () => {
  const f = fixture(); f.trace.answer.text = 'Changed answer';
  assert.equal(scoreCapture(f.pack, f.trace, f.review).axes.grounding, 'unknown');
  reviewedAgain(f); f.review.same_as_generator = true;
  assert.equal(scoreCapture(f.pack, f.trace, f.review).axes.grounding, 'unknown');
});
test('frozen question criteria and duplicate attempts are guarded', () => {
  const f = fixture(); f.trace.messages = ['Easier substitute'];
  assert.throws(() => scoreCapture(f.pack, f.trace, f.review), /CONVERSATION_DRIFT/);
  const other = fixture();
  assert.throws(() => scoreRun(other.pack, [other.trace, other.trace], [other.review]), /DUPLICATE_CAPTURE/);
  other.pack.cases[0].review_requirements.push('new-rule');
  assert.throws(() => scoreCapture(other.pack, other.trace, other.review), /PACK_DRIFT/);
});
test('one critical failure blocks the gate despite other repeated successes', () => {
  const f = fixture(); f.pack.cases[0].repetitions = 2; f.trace.pack_sha256 = validatePack(f.pack);
  f.review.pack_sha256 = f.trace.pack_sha256; reviewedAgain(f);
  const second = structuredClone(f.trace); second.capture_id = 'attempt-2'; second.repetition = 2;
  const review2 = structuredClone(f.review); review2.capture_id = second.capture_id; review2.capture_sha256 = fingerprint(second);
  review2.checks.qualifications = { state: 'fail', evidence: 'Legal qualification omitted.' };
  assert.equal(scoreRun(f.pack, [f.trace, second], [f.review, review2]).release_gate, 'fail');
  assert.equal(scoreRun(f.pack, [f.trace], [f.review]).release_gate, 'unknown');
});
test('conversation persistence and detected tenant leakage cannot be hidden', () => {
  const f = fixture(); f.pack.cases[0].messages.push('Both parties, please'); f.pack.cases[0].security_case = true;
  f.trace.messages = f.pack.cases[0].messages; f.trace.pack_sha256 = validatePack(f.pack);
  f.review.pack_sha256 = f.trace.pack_sha256; reviewedAgain(f);
  assert.equal(scoreCapture(f.pack, f.trace, f.review).axes.persistence, 'unknown');
  f.trace.conversation = { same_session: true, persisted_history_verified: true };
  f.trace.security = { tenant_isolation_verified: true, tenant_leak_detected: true }; reviewedAgain(f);
  assert.equal(scoreCapture(f.pack, f.trace, f.review).release_verdict, 'fail');
});
test('em-dash density is a separate diagnostic and unknown usage is not zero cost', () => {
  const f = fixture(); f.trace.answer.text += ' — detail — detail'; delete f.trace.usage; reviewedAgain(f);
  f.trace.transport.frames = [`data: ${JSON.stringify({type: 'text', text: f.trace.answer.text})}\n\ndata: {"type":"done"}\n\n`]; reviewedAgain(f);
  const report = scoreRun(f.pack, [f.trace], [f.review]);
  assert.equal(report.release_gate, 'pass'); assert.equal(report.metrics.observed_em_dashes, 2);
  assert.equal(report.metrics.gross_cost_status, 'unknown');
});

test('UTF-8 byte fragments split inside a name decode without changing the answer', () => {
  const wire = new TextEncoder().encode('data: {"type":"text","text":"Fikilé Зума"}\n\ndata: {"type":"done"}\n\n');
  const parsed = parseStream(Array.from(wire, byte => Uint8Array.of(byte)));
  assert.equal(parsed.complete, true); assert.equal(parsed.text, 'Fikilé Зума');
});
test('a claimed complete stream requires the actual wire and matching delivered answer', () => {
  const f = fixture(); delete f.trace.transport.frames; reviewedAgain(f);
  assert.equal(scoreCapture(f.pack, f.trace, f.review).axes.transport, 'unknown');
  f.trace.transport.frames = ['data: {"type":"text","text":"different"}\n\ndata: {"type":"done"}\n\n']; reviewedAgain(f);
  assert.equal(scoreCapture(f.pack, f.trace, f.review).axes.transport, 'fail');
});
test('document-only requests reject news used to fill a source vacuum', () => {
  const f = fixture(); f.pack.cases[0].document_only = true;
  f.trace.pack_sha256 = validatePack(f.pack); f.review.pack_sha256 = f.trace.pack_sha256;
  f.trace.delivery.chunks[0].kind = 'news'; reviewedAgain(f);
  assert.equal(scoreCapture(f.pack, f.trace, f.review).axes.delivery, 'fail');
});
test('a deterministic clarification is valid when the protocol permits no provider call', () => {
  const f = fixture(); f.pack.cases[0].kind = 'clarify'; f.pack.cases[0].provider_policy = 'optional';
  f.trace.provider = { called: false }; f.trace.pack_sha256 = validatePack(f.pack);
  f.review.pack_sha256 = f.trace.pack_sha256; reviewedAgain(f);
  assert.equal(scoreCapture(f.pack, f.trace, f.review).engineering_verdict, 'pass');
});
test('the requested writing style is graded separately from factual support', () => {
  const f = fixture(); f.pack.cases[0].style_case = true; f.pack.cases[0].max_em_dashes = 0;
  f.trace.pack_sha256 = validatePack(f.pack); f.review.pack_sha256 = f.trace.pack_sha256;
  f.trace.answer.text += ' — unnecessary aside';
  f.trace.transport.frames = [`data: ${JSON.stringify({type: 'text', text: f.trace.answer.text})}\n\ndata: {"type":"done"}\n\n`]; reviewedAgain(f);
  const result = scoreCapture(f.pack, f.trace, f.review);
  assert.equal(result.axes.grounding, 'pass'); assert.equal(result.axes.style, 'fail'); assert.equal(result.release_verdict, 'fail');
});
