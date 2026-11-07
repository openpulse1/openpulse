import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { admitShadowRerank, resetShadowAdmissionForTests, type ShadowAdmission } from '@/lib/ai/rerank-shadow-admission';

const START = Date.parse('2026-11-04T22:00:00Z');
const MINUTE = 60_000;

function admitted(result: ShadowAdmission): () => void {
  if (!result.admitted) throw new Error(`expected admission, got ${result.reason}`);
  return result.release;
}
const reason = (result: ShadowAdmission) => (result.admitted ? 'admitted' : result.reason);
// I release each admitted call at once, so only the allowance under test applies.
const admitAndRelease = (random?: () => number) => {
  const result = admitShadowRerank(random);
  if (result.admitted) result.release();
  return reason(result);
};

beforeEach(() => {
  resetShadowAdmissionForTests();
  vi.useFakeTimers();
  vi.setSystemTime(START);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('shadow rerank admission', () => {
  it('admits at most two concurrent calls by default, rejects rather than queues, and frees a slot on release', () => {
    const first = admitted(admitShadowRerank());
    const second = admitted(admitShadowRerank());
    expect(reason(admitShadowRerank())).toBe('concurrency');
    first();
    first(); // a second release of the same call must not free another slot
    const third = admitted(admitShadowRerank());
    expect(reason(admitShadowRerank())).toBe('concurrency');
    second();
    third();
    expect(admitAndRelease()).toBe('admitted');
  });

  it('honours a configured concurrency limit, and 0 disables calls', () => {
    vi.stubEnv('OPENPULSE_RERANK_SHADOW_MAX_CONCURRENT', '1');
    const release = admitted(admitShadowRerank());
    expect(reason(admitShadowRerank())).toBe('concurrency');
    release();
    vi.stubEnv('OPENPULSE_RERANK_SHADOW_MAX_CONCURRENT', '0');
    expect(reason(admitShadowRerank())).toBe('concurrency');
  });

  it('exhausts the rolling hourly allowance and reopens as old calls leave the window', () => {
    vi.stubEnv('OPENPULSE_RERANK_SHADOW_MAX_PER_HOUR', '3');
    expect(admitAndRelease()).toBe('admitted');
    vi.advanceTimersByTime(20 * MINUTE);
    expect(admitAndRelease()).toBe('admitted');
    expect(admitAndRelease()).toBe('admitted');
    expect(admitAndRelease()).toBe('hourly_allowance');
    vi.advanceTimersByTime(39 * MINUTE);
    expect(admitAndRelease()).toBe('hourly_allowance');
    vi.advanceTimersByTime(1 * MINUTE + 1);
    expect(admitAndRelease()).toBe('admitted');
    expect(admitAndRelease()).toBe('hourly_allowance');
  });

  it('defaults to 20 calls an hour', () => {
    for (let n = 0; n < 20; n++) expect(admitAndRelease()).toBe('admitted');
    expect(admitAndRelease()).toBe('hourly_allowance');
  });

  it('exhausts the UTC daily allowance and resets at UTC midnight', () => {
    vi.stubEnv('OPENPULSE_RERANK_SHADOW_MAX_PER_DAY', '2');
    vi.stubEnv('OPENPULSE_RERANK_SHADOW_MAX_PER_HOUR', '100');
    expect(admitAndRelease()).toBe('admitted');
    expect(admitAndRelease()).toBe('admitted');
    expect(admitAndRelease()).toBe('daily_allowance');
    vi.setSystemTime(Date.parse('2026-11-04T23:59:59.999Z'));
    expect(admitAndRelease()).toBe('daily_allowance');
    vi.setSystemTime(Date.parse('2026-11-05T00:00:00Z'));
    expect(admitAndRelease()).toBe('admitted');
    expect(admitAndRelease()).toBe('admitted');
    expect(admitAndRelease()).toBe('daily_allowance');
  });

  it('defaults to 100 calls a UTC day', () => {
    vi.stubEnv('OPENPULSE_RERANK_SHADOW_MAX_PER_HOUR', '1000');
    for (let n = 0; n < 100; n++) expect(admitAndRelease()).toBe('admitted');
    expect(admitAndRelease()).toBe('daily_allowance');
  });

  it('stops for good once the cumulative cap is used, across hours and days', () => {
    vi.stubEnv('OPENPULSE_RERANK_SHADOW_MAX_TOTAL', '3');
    for (let n = 0; n < 3; n++) expect(admitAndRelease()).toBe('admitted');
    expect(admitAndRelease()).toBe('total_cap');
    vi.advanceTimersByTime(3 * 24 * 60 * MINUTE);
    expect(admitAndRelease()).toBe('total_cap');
  });

  it('defaults the cumulative cap to 400 calls', () => {
    vi.stubEnv('OPENPULSE_RERANK_SHADOW_MAX_PER_HOUR', '100000');
    vi.stubEnv('OPENPULSE_RERANK_SHADOW_MAX_PER_DAY', '100000');
    for (let n = 0; n < 400; n++) expect(admitAndRelease()).toBe('admitted');
    expect(admitAndRelease()).toBe('total_cap');
  });

  it('samples: 0 never admits, 1 always does, a fraction admits draws below it', () => {
    const random = vi.fn(() => 0);
    vi.stubEnv('OPENPULSE_RERANK_SHADOW_SAMPLE_RATE', '0');
    expect(admitAndRelease(random)).toBe('sampled_out');
    vi.stubEnv('OPENPULSE_RERANK_SHADOW_SAMPLE_RATE', '1');
    expect(admitAndRelease(random)).toBe('admitted');
    expect(random).not.toHaveBeenCalled();
    vi.stubEnv('OPENPULSE_RERANK_SHADOW_SAMPLE_RATE', '0.25');
    expect(admitAndRelease(() => 0.24)).toBe('admitted');
    expect(admitAndRelease(() => 0.25)).toBe('sampled_out');
  });

  it('does not use any allowance for a sampled-out or rejected call', () => {
    vi.stubEnv('OPENPULSE_RERANK_SHADOW_MAX_TOTAL', '1');
    vi.stubEnv('OPENPULSE_RERANK_SHADOW_SAMPLE_RATE', '0');
    for (let n = 0; n < 5; n++) expect(admitAndRelease()).toBe('sampled_out');
    vi.stubEnv('OPENPULSE_RERANK_SHADOW_SAMPLE_RATE', '1');
    expect(admitAndRelease()).toBe('admitted');
  });

  it.each(['', '  ', 'abc', '-1', '2.5', '1e3'])('uses the defaults for an invalid limit %j', (value) => {
    vi.stubEnv('OPENPULSE_RERANK_SHADOW_MAX_CONCURRENT', value);
    admitted(admitShadowRerank());
    admitted(admitShadowRerank());
    expect(reason(admitShadowRerank())).toBe('concurrency');
  });

  it.each(['-0.1', '1.5', 'half', 'NaN'])('uses the full sampling rate for an invalid rate %j', (value) => {
    vi.stubEnv('OPENPULSE_RERANK_SHADOW_SAMPLE_RATE', value);
    expect(admitAndRelease(() => 0.99)).toBe('admitted');
  });
});
