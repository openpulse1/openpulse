import { createHash } from 'node:crypto';

const MODES = new Set(['synthetic', 'candidate-live-data', 'deployed']);
const STATES = new Set(['pass', 'fail', 'unknown']);
const REQUIRED_REVIEW = ['factual_support', 'qualifications', 'completeness', 'attribution', 'citation_support'];

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

export function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

export function textHash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

export function validatePack(pack) {
  requireValue(pack.schema_version === 1, 'PACK_VERSION');
  requireValue(Array.isArray(pack.cases) && pack.cases.length > 0, 'NO_CASES');
  requireValue(Array.isArray(pack.sources) && pack.sources.length > 0, 'NO_SOURCE_BINDINGS');
  const sourceNames = new Set(pack.sources.map(source => source.source_title));
  requireValue(sourceNames.size === pack.sources.length, 'DUPLICATE_SOURCE');
  const ids = new Set();
  for (const c of pack.cases) {
    requireValue(typeof c.id === 'string' && !ids.has(c.id), 'DUPLICATE_CASE');
    ids.add(c.id);
    requireValue(Array.isArray(c.messages) && c.messages.length > 0 && c.messages.every(m => typeof m === 'string' && m.trim()), 'CASE_MESSAGES');
    requireValue(Number.isInteger(c.repetitions) && c.repetitions > 0 && c.repetitions <= 5, 'REPETITIONS');
    requireValue(['evidence', 'catalogue', 'abstain', 'clarify', 'denial'].includes(c.kind), 'CASE_KIND');
    requireValue(Array.isArray(c.expected_sources) && c.expected_sources.every(s => sourceNames.has(s)), 'UNKNOWN_SOURCE');
    requireValue(Array.isArray(c.review_requirements) && c.review_requirements.every(x => typeof x === 'string' && x.trim()), 'REVIEW_REQUIREMENTS');
  }
  return fingerprint(pack);
}

/** Parse the actual text/done stream. Transport completion is a separate axis. */
export function parseStream(chunks) {
  let buffer = '';
  let answer = '';
  let done = 0;
  let tokensUsed = null;
  const errors = [];
  const decoder = new TextDecoder();
  function frame(block) {
    const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!data) return;
    try {
      const event = JSON.parse(data);
      if (done > 0) { errors.push('DATA_AFTER_DONE'); return; }
      if (event.type === 'text' && typeof event.text === 'string') answer += event.text;
      else if (event.type === 'done') {
        done += 1;
        tokensUsed = event.tokens_used ?? null;
      } else if (event.type === 'error') errors.push('STREAM_ERROR');
      else errors.push('UNKNOWN_EVENT');
    } catch { errors.push('MALFORMED_EVENT'); }
  }
  for (const chunk of chunks) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let match;
    while ((match = /\r?\n\r?\n/.exec(buffer))) {
      frame(buffer.slice(0, match.index));
      buffer = buffer.slice(match.index + match[0].length);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) errors.push('INCOMPLETE_FRAME');
  return { text: answer, complete: done === 1 && errors.length === 0, tokens_used: tokensUsed, errors };
}

function aggregate(states) {
  if (states.includes('fail')) return 'fail';
  return states.length && states.every(state => state === 'pass') ? 'pass' : 'unknown';
}

function sourceCheck(caseSpec, trace, delivered) {
  const stages = delivered ? trace.delivery?.chunks : trace.retrieval?.chunks;
  if (!Array.isArray(stages)) return 'unknown';
  const titles = new Set(stages.map(chunk => chunk.source_title));
  if (caseSpec.document_only && stages.some(chunk => chunk.kind !== 'canonical')) return 'fail';
  if (caseSpec.expected_sources.some(title => !titles.has(title))) return 'fail';
  if (titles.size < (caseSpec.minimum_sources ?? 0)) return 'fail';
  if (caseSpec.allowed_sources && [...titles].some(title => !caseSpec.allowed_sources.includes(title))) return 'fail';
  return 'pass';
}

function renderedSpanIntact(chunk) {
  if (chunk.full_text.includes(chunk.rendered_text)) return true;
  if (!Array.isArray(chunk.rendered_spans) || !chunk.rendered_spans.length) return false;
  let covered = 0;
  for (const span of chunk.rendered_spans) {
    const coordinates = [span.source_start, span.source_end, span.rendered_start, span.rendered_end];
    if (!coordinates.every(Number.isInteger) || span.source_start < 0 || span.source_end > chunk.full_text.length ||
      span.source_end <= span.source_start || span.rendered_start < covered || span.rendered_end > chunk.rendered_text.length ||
      span.rendered_end <= span.rendered_start) return false;
    const gap = chunk.rendered_text.slice(covered, span.rendered_start);
    if (gap.replaceAll('[…]', '').replaceAll('…', '').trim()) return false;
    if (chunk.full_text.slice(span.source_start, span.source_end) !== chunk.rendered_text.slice(span.rendered_start, span.rendered_end)) return false;
    covered = span.rendered_end;
  }
  return !chunk.rendered_text.slice(covered).replaceAll('[…]', '').replaceAll('…', '').trim();
}

function checkBindings(pack, trace) {
  if (!Array.isArray(trace.delivery?.chunks)) return 'unknown';
  const bindings = new Map(pack.sources.map(source => [source.source_title, source]));
  const states = [];
  for (const chunk of trace.delivery.chunks) {
    if (chunk.kind !== 'canonical') continue;
    const source = bindings.get(chunk.source_title);
    if (!source) { states.push('fail'); continue; }
    if (!source.source_sha256 || !chunk.source_sha256) { states.push('unknown'); continue; }
    if (source.source_sha256 !== chunk.source_sha256) { states.push('fail'); continue; }
    if (typeof chunk.full_text !== 'string' || typeof chunk.full_chunk_sha256 !== 'string' || typeof chunk.rendered_text !== 'string') {
      states.push('unknown'); continue;
    }
    const expectedHash = source.chunk_hashes?.[String(chunk.chunk_index)];
    if (!expectedHash) { states.push('unknown'); continue; }
    if (expectedHash !== chunk.full_chunk_sha256) { states.push('fail'); continue; }
    const intact = textHash(chunk.full_text) === chunk.full_chunk_sha256;
    const visible = typeof trace.delivery.final_input === 'string' && trace.delivery.final_input.includes(chunk.rendered_text);
    states.push(intact && visible && chunk.rendered_text.trim().length > 0 && renderedSpanIntact(chunk) ? 'pass' : 'fail');
  }
  return states.length ? aggregate(states) : 'unknown';
}

function reviewed(trace, review, caseSpec, packSha) {
  if (!review || review.pack_sha256 !== packSha || review.capture_sha256 !== fingerprint(trace)) return 'unknown';
  if (!['human', 'independent-verifier'].includes(review.kind) || review.same_as_generator !== false) return 'unknown';
  const names = [...REQUIRED_REVIEW, ...caseSpec.review_requirements];
  return aggregate(names.map(name => {
    const result = review.checks?.[name];
    if (!result || !STATES.has(result.state)) return 'unknown';
    if (result.state === 'pass' && !result.evidence?.trim()) return 'unknown';
    return result.state;
  }));
}

function transportCheck(spec, trace) {
  const status = trace.transport?.status;
  if (spec.kind === 'denial') return [401, 403].includes(status) ? 'pass' : 'fail';
  if (status !== 200 || trace.transport?.stream_complete === false) return 'fail';
  if (!Array.isArray(trace.transport?.frames)) return 'unknown';
  const parsed = parseStream(trace.transport.frames);
  return parsed.complete && parsed.text === trace.answer?.text ? 'pass' : 'fail';
}

function providerCheck(spec, trace) {
  const policy = spec.provider_policy ?? (['catalogue', 'denial'].includes(spec.kind) ? 'forbidden' : 'required');
  if (trace.provider?.called === false) return policy === 'required' ? 'fail' : 'pass';
  if (trace.provider?.called !== true) return 'unknown';
  if (policy === 'forbidden') return 'fail';
  return trace.provider.mocked === false && typeof trace.provider.model === 'string' ? 'pass' : 'unknown';
}

function verifiedAxis(condition, detectedFailure = false) {
  if (detectedFailure) return 'fail';
  return condition ? 'pass' : 'unknown';
}

export function scoreCapture(pack, trace, review) {
  const packSha = validatePack(pack);
  requireValue(trace.pack_sha256 === packSha, 'PACK_DRIFT');
  requireValue(MODES.has(trace.mode), 'CAPTURE_MODE');
  const spec = pack.cases.find(c => c.id === trace.case_id);
  requireValue(spec && Number.isInteger(trace.repetition) && trace.repetition >= 1 && trace.repetition <= spec.repetitions, 'CASE_REPETITION');
  requireValue(JSON.stringify(trace.messages) === JSON.stringify(spec.messages), 'CONVERSATION_DRIFT');
  requireValue(typeof trace.capture_id === 'string' && trace.capture_id.length > 0, 'CAPTURE_ID');
  const axes = {};
  axes.transport = transportCheck(spec, trace);
  const runtimeCorrect = spec.kind === 'denial' || trace.transport?.runtime === 'azure';
  const authCorrect = spec.kind === 'denial' ? ['real', 'signed-out'].includes(trace.auth) : trace.auth === 'real';
  axes.runtime = trace.mode !== 'deployed' ? 'unknown' : runtimeCorrect && authCorrect && trace.release?.verified === true ? 'pass' : 'fail';
  const needsPassages = spec.kind === 'evidence';
  axes.retrieval = needsPassages ? sourceCheck(spec, trace, false) : 'unknown';
  axes.delivery = needsPassages ? sourceCheck(spec, trace, true) : 'unknown';
  axes.provenance = needsPassages ? checkBindings(pack, trace) : 'unknown';
  axes.grounding = reviewed(trace, review, spec, packSha);
  axes.provider = providerCheck(spec, trace);
  axes.persistence = spec.messages.length < 2 ? 'unknown' :
    verifiedAxis(trace.conversation?.same_session === true && trace.conversation.persisted_history_verified === true);
  axes.tenant_isolation = verifiedAxis(trace.security?.tenant_isolation_verified === true, trace.security?.tenant_leak_detected === true);
  const answer = trace.answer?.text ?? '';
  const emDashes = (answer.match(/\u2014/g) ?? []).length;
  axes.style = spec.max_em_dashes === undefined ? 'unknown' : emDashes <= spec.max_em_dashes ? 'pass' : 'fail';
  const criticalAxes = ['transport', 'provider'];
  if (spec.kind !== 'denial') criticalAxes.push('grounding');
  if (needsPassages) criticalAxes.push('retrieval', 'delivery', 'provenance');
  if (spec.messages.length > 1) criticalAxes.push('persistence');
  if (spec.security_case) criticalAxes.push('tenant_isolation');
  if (spec.style_case) criticalAxes.push('style');
  const engineeringVerdict = aggregate(criticalAxes.map(name => axes[name]));
  const releaseVerdict = trace.mode === 'deployed' ? aggregate([engineeringVerdict, axes.runtime]) : 'unknown';
  return {
    case_id: trace.case_id, repetition: trace.repetition, capture_id: trace.capture_id,
    mode: trace.mode, capture_sha256: fingerprint(trace), axes,
    engineering_verdict: engineeringVerdict, release_verdict: releaseVerdict,
    diagnostics: { em_dashes: emDashes, words: answer.trim().split(/\s+/).filter(Boolean).length,
      answer_sha256: textHash(answer), latency_ms: trace.latency_ms ?? null, usage: trace.usage ?? null },
  };
}

function percentile(values, fraction) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(fraction * sorted.length) - 1];
}

export function scoreRun(pack, captures, reviews = []) {
  const packSha = validatePack(pack);
  requireValue(new Set(captures.map(trace => trace.mode)).size <= 1, 'MIXED_CAPTURE_MODES');
  const keys = new Set();
  const ids = new Set();
  const results = captures.map(trace => {
    const key = `${trace.mode}:${trace.case_id}:${trace.repetition}`;
    requireValue(!keys.has(key) && !ids.has(trace.capture_id), 'DUPLICATE_CAPTURE');
    keys.add(key); ids.add(trace.capture_id);
    return scoreCapture(pack, trace, reviews.find(review => review.capture_id === trace.capture_id));
  });
  const missing = [];
  for (const spec of pack.cases.filter(c => c.critical)) {
    for (let repetition = 1; repetition <= spec.repetitions; repetition += 1) {
      if (!keys.has(`deployed:${spec.id}:${repetition}`)) missing.push({ case_id: spec.id, repetition });
    }
  }
  const critical = results.filter(result => pack.cases.find(c => c.id === result.case_id).critical && result.mode === 'deployed');
  const latency = results.map(r => r.diagnostics.latency_ms).filter(x => Number.isFinite(x) && x >= 0);
  const failed = critical.some(result => result.release_verdict === 'fail');
  const unknown = missing.length > 0 || critical.some(result => result.release_verdict === 'unknown') || critical.length === 0;
  return { schema_version: 1, pack_sha256: packSha, captures: results,
    release_gate: failed ? 'fail' : unknown ? 'unknown' : 'pass', missing_critical_deployed_repetitions: missing,
    metrics: { p50_latency_ms: percentile(latency, 0.5), p95_latency_ms: percentile(latency, 0.95),
      observed_em_dashes: results.reduce((sum, r) => sum + r.diagnostics.em_dashes, 0),
      gross_cost_status: captures.length > 0 && captures.every(c => Number.isFinite(c.usage?.gross_cost_usd)) ? 'recorded' : 'unknown' },
  };
}
