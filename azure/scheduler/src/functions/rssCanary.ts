import { app, InvocationContext, Timer } from '@azure/functions';
import { invokeRoute, BENIGN_OUTCOMES } from '../lib/invoke-route.js';

/**
 * RSS scheduler timer.
 *
 * The function name MUST stay `rssCanary`: the app setting
 * `AzureWebJobs.rssCanary.Disabled=true` is keyed to it, and that setting is
 * what keeps this harmless until it is deliberately enabled.
 *
 * Schedule is an NCRONTAB expression (6 fields, seconds first). The production
 * default is every 30 minutes at :15 and :45 — deliberately offset from the
 * GitHub RSS schedule at :00/:30 so the two interleave rather than collide
 * during the transition window. RSS_SCHEDULE overrides it without a code change.
 */
const SCHEDULE = process.env.RSS_SCHEDULE ?? '0 15,45 * * * *';
const ROUTE = '/api/ingest/rss';

export async function rssCanary(_timer: Timer, context: InvocationContext): Promise<void> {
  const baseUrl = process.env.APP_BASE_URL ?? '';
  // Resolved by the host from a Key Vault reference. Read here, never logged.
  const cronSecret = process.env.CRON_SECRET ?? '';

  if (!baseUrl || !cronSecret) {
    // Names only. Never report which value was present.
    const missing = [!baseUrl && 'APP_BASE_URL', !cronSecret && 'CRON_SECRET'].filter(Boolean);
    context.error(
      JSON.stringify({
        event: 'scheduler_run',
        invocationId: context.invocationId,
        callerTag: 'azure',
        route: ROUTE,
        outcome: 'config_missing', failedSources: [],
        missing,
      })
    );
    // Log THEN throw. Returning normally marks the invocation Succeeded, so a
    // misconfigured app would sit there reporting healthy runs while ingesting
    // nothing — the failure mode hardest to notice. The message names the
    // missing settings only; it never carries a value.
    throw new Error(`SCHEDULER_CONFIG_MISSING: ${missing.join(',')}`);
  }

  const telemetry = await invokeRoute({
    baseUrl,
    cronSecret,
    route: ROUTE,
    invocationId: context.invocationId,
    // The ingest route's 200 means "the window was serviced", not "the fleet
    // is healthy". Missing or unrecognised health is a failure here.
    requireHealth: true,
  });

  // Structured only. Carries no article content, no headers, no secret, no
  // personal data and no per-article URLs — the route is a constant.
  const line = JSON.stringify({ event: 'scheduler_run', ...telemetry });

  // Only these three mean "the window is covered, nobody needs to act".
  // Everything else — config_missing, auth_failed, throttled after exhaustion,
  // transport_failed, upstream_failed, retry_exhausted — is a failed run, and a
  // failed run must mark the invocation Failed so it appears in Application
  // Insights failure metrics and can raise an alert. Structured-log first so the
  // detail survives, then throw a SANITIZED error: the thrown message carries
  // only the outcome and identifiers, never a response body, header or secret.
  if ((BENIGN_OUTCOMES as readonly string[]).includes(telemetry.outcome)) {
    if (telemetry.outcome === 'warning') context.warn(line);
    else context.log(line);
    return;
  }

  context.error(line);
  throw new Error(
    `SCHEDULER_RUN_FAILED: outcome=${telemetry.outcome} status=${telemetry.httpStatus ?? 'none'} attempts=${telemetry.attempts}`
  );
}

app.timer('rssCanary', {
  schedule: SCHEDULE,
  runOnStartup: false,
  handler: rssCanary,
});
