import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { PRICING, SPEND, TOKEN_BOUND_ASSUMPTION } from './config';

export const utf8Bytes = (text: string): number => Buffer.byteLength(text, 'utf8');

/**
 * Conservative search-unit bound for ONE Rerank attempt.
 *
 * Documented: a billed query holds up to 100 document chunks; each chunk holds
 * up to 500 tokens including the query; longer documents are split.
 * Assumed (config.TOKEN_BOUND_ASSUMPTION): tokens <= UTF-8 bytes, plus a
 * special-token allowance per chunk.
 *
 * The query is counted inside EVERY chunk, so a longer query shrinks each
 * chunk's room for document text. That is the pessimistic reading of
 * "inclusive of the query", and the one that bounds from above.
 */
export function boundSearchUnits(query: string, documents: string[]): {
  units: number; chunks: number; perDocumentChunks: number[];
} {
  const queryTokens = utf8Bytes(query) * TOKEN_BOUND_ASSUMPTION.tokensPerUtf8Byte;
  const room = PRICING.tokensPerChunk - queryTokens - TOKEN_BOUND_ASSUMPTION.specialTokensPerChunk;
  if (room <= 0) {
    throw new Error(`BILLING_BOUND_UNDEFINED: query of ${queryTokens} bound tokens leaves no room in a ${PRICING.tokensPerChunk}-token chunk`);
  }
  const perDocumentChunks = documents.map((doc) =>
    Math.max(1, Math.ceil((utf8Bytes(doc) * TOKEN_BOUND_ASSUMPTION.tokensPerUtf8Byte) / room)));
  const chunks = perDocumentChunks.reduce((sum, n) => sum + n, 0);
  return { units: Math.ceil(chunks / PRICING.chunksPerSearchUnit), chunks, perDocumentChunks };
}

export const unitsToUsd = (units: number): number => Math.round(units * PRICING.usdPerSearchUnit * 1e6) / 1e6;

export type LedgerEntry = {
  at_utc: string;
  case_id: string;
  repetition: number;
  bound_units: number;
  outcome: 'sent_ok' | 'sent_error' | 'sent_timeout' | 'refused_cap' | 'refused_stop';
  detail?: string;
};

export type LedgerState = {
  cap_units: number;
  reserved_units: number;
  stopped: boolean;
  stop_reason: string | null;
  entries: LedgerEntry[];
};

/**
 * Persistent spend ledger. Every attempt is reserved BEFORE it is sent and is
 * never released afterwards — a failed, throttled or timed-out request may
 * still have been billed, so it is counted as if it were. Re-running the
 * benchmark reads the same file, so a restart cannot reset the cap.
 */
export class SpendLedger {
  private state: LedgerState;

  constructor(private readonly path: string | null, capUnits: number) {
    if (!Number.isInteger(capUnits) || capUnits <= 0) throw new Error('LEDGER_CAP_INVALID');
    if (capUnits > SPEND.hardMaxUnits) throw new Error(`LEDGER_CAP_ABOVE_HARD_MAX: ${capUnits} > ${SPEND.hardMaxUnits}`);
    if (path && existsSync(path)) {
      const loaded = JSON.parse(readFileSync(path, 'utf8')) as LedgerState;
      // Reservations and a stop persist across sessions; the cap is set per
      // session. Because every cap is at most SPEND.hardMaxUnits and reserved
      // units are never released, total spend across all sessions can never
      // exceed the hard maximum — which is the invariant that matters. A cap
      // below what is already reserved is refused rather than silently honoured.
      if (capUnits < loaded.reserved_units) throw new Error(`LEDGER_CAP_BELOW_RESERVED: ${capUnits} < ${loaded.reserved_units}`);
      this.state = { ...loaded, cap_units: capUnits };
    } else {
      this.state = { cap_units: capUnits, reserved_units: 0, stopped: false, stop_reason: null, entries: [] };
    }
    this.persist();
  }

  get snapshot(): Readonly<LedgerState> { return this.state; }
  get remainingUnits(): number { return this.state.cap_units - this.state.reserved_units; }

  /** Reserve an attempt's bound. Returns false, and records why, if refused. */
  reserve(caseId: string, repetition: number, boundUnits: number): boolean {
    const base = { at_utc: new Date().toISOString(), case_id: caseId, repetition, bound_units: boundUnits };
    if (this.state.stopped) {
      this.state.entries.push({ ...base, outcome: 'refused_stop', detail: this.state.stop_reason ?? undefined });
      this.persist();
      return false;
    }
    if (this.state.reserved_units + boundUnits > this.state.cap_units) {
      this.state.entries.push({ ...base, outcome: 'refused_cap', detail: `reserved ${this.state.reserved_units} + ${boundUnits} > cap ${this.state.cap_units}` });
      this.persist();
      return false;
    }
    this.state.reserved_units += boundUnits;
    this.persist();
    return true;
  }

  /** Record what happened to a reserved attempt. The reservation stands. */
  settle(caseId: string, repetition: number, boundUnits: number, outcome: LedgerEntry['outcome'], detail?: string): void {
    this.state.entries.push({ at_utc: new Date().toISOString(), case_id: caseId, repetition, bound_units: boundUnits, outcome, detail });
    this.persist();
  }

  /** Stop all further sends for this ledger, persistently. */
  stop(reason: string): void {
    this.state.stopped = true;
    this.state.stop_reason = reason;
    this.persist();
  }

  private persist(): void {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, JSON.stringify(this.state, null, 2));
  }
}
