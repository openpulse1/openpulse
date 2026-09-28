/** Bound each database request and the whole job, including response reads. */
export function boundedFetch(deadline: number, fetchImpl: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('JOB_DEADLINE');
    const signals = [AbortSignal.timeout(Math.min(15_000, remaining))];
    if (init?.signal) signals.push(init.signal);
    return fetchImpl(input, { ...init, signal: AbortSignal.any(signals) });
  };
}
