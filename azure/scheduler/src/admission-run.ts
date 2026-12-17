export type Counts = { jobs: number; groupsAdded: number; overflow: number };

export async function admissionRun(enabled: boolean, work: () => Promise<Counts>, now = Date.now) {
  const start = now();
  const line = (outcome: 'disabled' | 'failed' | 'ok', jobs = 0, groupsAdded = 0, overflow = 0) =>
    ({ event: 'scheduler_run', route: 'entityReviewAdmission', outcome, jobs, groupsAdded, overflow,
      durationMs: now() - start });
  if (!enabled) return line('disabled');
  try {
    const { jobs, groupsAdded, overflow } = await work();
    if (![jobs, groupsAdded, overflow].every(n => Number.isSafeInteger(n) && n >= 0) || jobs > 100)
      throw Error('M4_COUNTERS');
    return line('ok', jobs, groupsAdded, overflow);
  } catch {
    return line('failed');
  }
}
