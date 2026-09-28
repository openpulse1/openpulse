/** New timers are opt-in independently of host-level Disabled settings. */
export const JOBS = [
  { name: 'narrativeTimer', setting: 'NARRATIVE_TIMER_ENABLED', schedule: '0 10 */2 * * *', route: '/api/narrative/detect' },
  { name: 'alertsTimer', setting: 'ALERTS_TIMER_ENABLED', schedule: '0 40 */2 * * *', route: '/api/alerts/evaluate' },
  { name: 'snapshotsTimer', setting: 'SNAPSHOTS_TIMER_ENABLED', schedule: '0 55 21 * * *', route: '/api/cron/daily-snapshots' },
] as const;

export function enabledJobs(env: Record<string, string | undefined>) {
  return JOBS.filter((job) => env[job.setting] === 'true');
}
