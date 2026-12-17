import { app, type InvocationContext } from '@azure/functions';

export async function entityDiscoveryWorker(context: InvocationContext) {
  const [{ discoveryDataApi }, { runEntityDiscovery }] = await Promise.all([
    import('../discovery/data-api.js'), import('../discovery/worker.js'),
  ]);
  const result = await runEntityDiscovery({
    lengthTierEnabled: process.env.ENTITY_LENGTH_TIER_ENABLED === 'true',
    token: process.env.DISCOVERY_DATA_API_TOKEN,
    enabled: process.env.ENTITY_DISCOVERY_WORKER_ENABLED === 'true', createStore: () => discoveryDataApi(process.env),
  });
  const line = JSON.stringify(result);
  if (result.outcome === 'failed') {
    context.error(line);
    throw new Error('ENTITY_DISCOVERY_WORKER_FAILED');
  }
  if (result.outcome === 'warning') context.warn(line);
  else context.log(line);
}

if (process.env.ENTITY_DISCOVERY_WORKER_ENABLED === 'true') {
  app.timer('entityDiscoveryWorker', {
    schedule: '0 7,22,37,52 * * * *', runOnStartup: false, useMonitor: true,
    handler: (_timer, context) => entityDiscoveryWorker(context),
  });
}
