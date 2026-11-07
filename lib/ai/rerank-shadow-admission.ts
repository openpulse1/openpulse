// Admission control for the shadow rerank call. It never waits: a call that is
// not admitted is skipped, so the shadow path cannot queue work behind answers.
//
// Settings (per process; an unset, blank or invalid value uses the default):
//   OPENPULSE_RERANK_SHADOW_MAX_CONCURRENT  in-flight calls, reject beyond   default 2
//   OPENPULSE_RERANK_SHADOW_MAX_PER_HOUR    calls in any rolling 60 minutes  default 20
//   OPENPULSE_RERANK_SHADOW_MAX_PER_DAY     calls per UTC calendar day       default 100
//   OPENPULSE_RERANK_SHADOW_MAX_TOTAL       calls for the process lifetime   default 400
//   OPENPULSE_RERANK_SHADOW_SAMPLE_RATE     share of eligible builds, 0..1   default 1
// Setting any limit to 0 stops shadow calls.
//
// Cost (price recorded in docs/dev-logs/2026-09-11.md): Cohere Rerank 3.5 on
// Bedrock is US$0.002 per search unit; a unit is one query over up to 100 chunks
// of 500 tokens including the query. A typical shadow call (under 100 short
// excerpts) is 1 unit. Under the repo's conservative billing assumption (tokens
// at most UTF-8 bytes, plus 16 special tokens per chunk), the largest call this
// path sends (100 passages cut to 4,000 ASCII characters, a question of about
// 100 bytes) is about 11 units, US$0.022.
// MAX_TOTAL is what protects the US$10 budget: 400 calls cost about US$0.80 at
// 1 unit and about US$8.80 at the 11-unit worst case, per process. MAX_PER_DAY
// keeps a long-lived process to about US$0.20 a day at 1 unit. These are
// per-process counters: restarts and extra instances each get a fresh allowance,
// and the AWS budget only alerts, so a hard account-wide stop would need a
// shared ledger.

export type ShadowSkipReason = 'sampled_out' | 'concurrency' | 'total_cap' | 'daily_allowance' | 'hourly_allowance';
export type ShadowAdmission = { admitted: true; release: () => void } | { admitted: false; reason: ShadowSkipReason };

const HOUR_MS = 60 * 60 * 1000;

let inFlight = 0;
let total = 0;
let day = '';
let dayCount = 0;
let hourly: number[] = [];

function limit(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : fallback;
}

function sampleRate(): number {
  const raw = process.env.OPENPULSE_RERANK_SHADOW_SAMPLE_RATE?.trim();
  if (!raw) return 1;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : 1;
}

export function admitShadowRerank(random: () => number = Math.random): ShadowAdmission {
  const rate = sampleRate();
  if (rate <= 0 || (rate < 1 && random() >= rate)) return { admitted: false, reason: 'sampled_out' };
  if (inFlight >= limit('OPENPULSE_RERANK_SHADOW_MAX_CONCURRENT', 2)) return { admitted: false, reason: 'concurrency' };
  if (total >= limit('OPENPULSE_RERANK_SHADOW_MAX_TOTAL', 400)) return { admitted: false, reason: 'total_cap' };

  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  if (today !== day) { day = today; dayCount = 0; }
  if (dayCount >= limit('OPENPULSE_RERANK_SHADOW_MAX_PER_DAY', 100)) return { admitted: false, reason: 'daily_allowance' };
  hourly = hourly.filter((at) => at > now - HOUR_MS);
  if (hourly.length >= limit('OPENPULSE_RERANK_SHADOW_MAX_PER_HOUR', 20)) return { admitted: false, reason: 'hourly_allowance' };

  // Admission is counted when granted and never refunded, so failed and
  // timed-out calls still use allowance (a sent request may still be billed).
  inFlight += 1;
  total += 1;
  dayCount += 1;
  hourly.push(now);
  let released = false;
  return { admitted: true, release: () => { if (!released) { released = true; inFlight -= 1; } } };
}

/** Test hook: clear every counter. */
export function resetShadowAdmissionForTests(): void {
  inFlight = 0; total = 0; day = ''; dayCount = 0; hourly = [];
}
