import type { RerankCommandOutput } from '@aws-sdk/client-bedrock-agent-runtime';
import { boundSearchUnits, type SpendLedger } from './billing';
import { buildRerankInput, RequestInvalidError } from './request';
import type { RerankTransport } from './transport';

export type FallbackReason =
  | 'request_invalid'   // refused before sending; never billed
  | 'ledger_stopped'    // a previous attempt stopped all sends
  | 'spend_cap'         // the bound would exceed the cap; not sent
  | 'timeout'           // deadline reached; counted as billed
  | 'access_denied'     // 403; stops the ledger
  | 'not_found'         // 404 model/ARN; stops the ledger
  | 'validation_error'  // 400 from the service; stops the ledger
  | 'throttled'         // 429 / quota; not retried
  | 'service_error'     // 5xx and dependency failures; not retried
  | 'malformed_response'
  | 'transport_error';

export type RerankOutcome =
  | { ok: true; order: number[]; scores: number[]; latencyMs: number; boundUnits: number; sent: true }
  | { ok: false; reason: FallbackReason; detail: string; latencyMs: number | null; boundUnits: number; sent: boolean };

const STOPPING: ReadonlySet<FallbackReason> = new Set(['access_denied', 'not_found', 'validation_error']);

function classifyError(err: unknown): FallbackReason {
  const name = (err as { name?: string })?.name ?? '';
  if (name === 'AbortError' || name === 'DeadlineExceeded') return 'timeout';
  if (name === 'AccessDeniedException') return 'access_denied';
  if (name === 'ResourceNotFoundException') return 'not_found';
  if (name === 'ValidationException') return 'validation_error';
  if (name === 'ThrottlingException' || name === 'ServiceQuotaExceededException') return 'throttled';
  if (['InternalServerException', 'BadGatewayException', 'DependencyFailedException', 'ConflictException'].includes(name)) return 'service_error';
  return 'transport_error';
}

/** Validates a response against the request it answers. Returns the order of
 *  document indices by descending relevance, or a reason it cannot be used. */
export function validateResponse(out: RerankCommandOutput, documentCount: number):
  { ok: true; order: number[]; scores: number[] } | { ok: false; detail: string } {
  if (out.nextToken) return { ok: false, detail: 'paginated response; following nextToken would be a second billable call' };
  const results = out.results;
  if (!Array.isArray(results)) return { ok: false, detail: 'results missing' };
  if (results.length !== documentCount) return { ok: false, detail: `results ${results.length} != documents ${documentCount}` };
  const scores = new Array<number>(documentCount).fill(Number.NaN);
  for (const r of results) {
    if (!Number.isInteger(r.index) || (r.index as number) < 0 || (r.index as number) >= documentCount) return { ok: false, detail: `index out of range: ${r.index}` };
    if (!Number.isFinite(r.relevanceScore)) return { ok: false, detail: `non-finite score at index ${r.index}` };
    if (!Number.isNaN(scores[r.index as number])) return { ok: false, detail: `duplicate index ${r.index}` };
    scores[r.index as number] = r.relevanceScore as number;
  }
  const order = scores.map((s, i) => ({ s, i })).sort((a, b) => (b.s - a.s) || (a.i - b.i)).map((x) => x.i);
  return { ok: true, order, scores };
}

export type RerankCall = {
  transport: RerankTransport;
  ledger: SpendLedger;
  caseId: string;
  repetition: number;
  query: string;
  documents: string[];
  deadlineMs: number;
  clock?: () => number;
};

/**
 * One rerank attempt: validate, bound, reserve, send under a deadline, check
 * the response. Never throws; every failure returns a reason, and the caller
 * falls back to the deterministic order.
 *
 * The deadline is enforced twice: the abort signal tears the request down, and
 * an independent timer settles the attempt even if a handler ignores the
 * signal. An attempt that reached the network is counted as billed whatever
 * happened next.
 */
export async function rerankOnce(call: RerankCall): Promise<RerankOutcome> {
  const clock = call.clock ?? (() => performance.now());
  let input;
  let bound: number;
  try {
    input = buildRerankInput(call.query, call.documents);
    bound = boundSearchUnits(call.query, call.documents).units;
  } catch (err) {
    const detail = err instanceof RequestInvalidError || err instanceof Error ? err.message : String(err);
    return { ok: false, reason: 'request_invalid', detail, latencyMs: null, boundUnits: 0, sent: false };
  }

  if (call.ledger.snapshot.stopped) {
    call.ledger.reserve(call.caseId, call.repetition, bound);
    return { ok: false, reason: 'ledger_stopped', detail: call.ledger.snapshot.stop_reason ?? 'stopped', latencyMs: null, boundUnits: bound, sent: false };
  }
  if (!call.ledger.reserve(call.caseId, call.repetition, bound)) {
    return { ok: false, reason: 'spend_cap', detail: `bound ${bound} exceeds remaining ${call.ledger.remainingUnits}`, latencyMs: null, boundUnits: bound, sent: false };
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Object.assign(new Error(`deadline ${call.deadlineMs} ms`), { name: 'DeadlineExceeded' }));
    }, call.deadlineMs);
  });

  const started = clock();
  try {
    const sending = call.transport.send(input, controller.signal);
    // If the deadline wins, the abandoned request may still reject later; that
    // rejection is expected and must not surface as an unhandled one.
    sending.catch(() => undefined);
    const out = await Promise.race([sending, deadline]);
    const latencyMs = clock() - started;
    const checked = validateResponse(out, call.documents.length);
    if (!checked.ok) {
      call.ledger.settle(call.caseId, call.repetition, bound, 'sent_error', `malformed: ${checked.detail}`);
      return { ok: false, reason: 'malformed_response', detail: checked.detail, latencyMs, boundUnits: bound, sent: true };
    }
    call.ledger.settle(call.caseId, call.repetition, bound, 'sent_ok');
    return { ok: true, order: checked.order, scores: checked.scores, latencyMs, boundUnits: bound, sent: true };
  } catch (err) {
    const latencyMs = clock() - started;
    const reason = classifyError(err);
    const detail = `${(err as { name?: string })?.name ?? 'Error'}: ${String((err as Error)?.message ?? err).slice(0, 200)}`;
    call.ledger.settle(call.caseId, call.repetition, bound, reason === 'timeout' ? 'sent_timeout' : 'sent_error', detail);
    if (STOPPING.has(reason)) call.ledger.stop(`${reason} on ${call.caseId}#${call.repetition}`);
    return { ok: false, reason, detail, latencyMs, boundUnits: bound, sent: true };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
