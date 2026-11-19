import { app, InvocationContext } from '@azure/functions';
import { enabledJobs, JOBS } from '../lib/jobs.js';
import { invokeRoute, BENIGN_OUTCOMES } from '../lib/invoke-route.js';

export async function runBackgroundJob(
  job: typeof JOBS[number],
  context: InvocationContext,
): Promise<void> {
  const baseUrl = process.env.APP_BASE_URL;
  const cronSecret = process.env.CRON_SECRET;
  if (!baseUrl || !cronSecret) {
    context.error(JSON.stringify({ event: 'scheduler_run', route: job.route, outcome: 'config_missing', failedSources: [] }));
    throw new Error('SCHEDULER_CONFIG_MISSING');
  }
  const result = await invokeRoute({
    baseUrl, cronSecret, route: job.route, invocationId: context.invocationId,
    requireHealth: true,
    // Activation requires the route's durable execution guard to be live.
    maxAttempts: 3,
  });
  const line = JSON.stringify({ event: 'scheduler_run', ...result });
  if (BENIGN_OUTCOMES.includes(result.outcome)) {
    if (result.outcome === 'warning') context.warn(line);
    else context.log(line);
    return;
  }
  context.error(line);
  throw new Error(`SCHEDULER_RUN_FAILED: ${result.outcome}`);
}

for (const job of enabledJobs(process.env)) {
  app.timer(job.name, {
    schedule: job.schedule,
    runOnStartup: false,
    handler: (_timer, context) => runBackgroundJob(job, context),
  });
}
