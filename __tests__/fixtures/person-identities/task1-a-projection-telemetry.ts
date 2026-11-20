import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { createCaptureTelemetry as createBaseTelemetry } from './task1-capture-telemetry';

/** Enforces the authorised first-twenty projection before the next reader operation. */
export function createCaptureTelemetry(config: Parameters<typeof createBaseTelemetry>[0]): ReturnType<typeof createBaseTelemetry> {
  if (config.mode !== 'head') throw new Error('A_ONLY_PROJECTION_ADAPTER');
  const telemetry = createBaseTelemetry(config);
  const started = performance.now();
  return { ...telemetry, complete(token, traceEnd, error) {
    telemetry.complete(token, traceEnd, error);
    if (error !== undefined || telemetry.operations.length !== 20) return;
    const elapsedMs = performance.now() - started;
    const projectedRuntimeMs = elapsedMs * 236 / 20;
    const projection = { status: projectedRuntimeMs > 1_800_000 ? 'STOP' : 'GO',
      operations: 20, totalOperations: 236, checkedAtUtc: new Date().toISOString(),
      elapsedMs, projectedRuntimeMs, limitMs: 1_800_000,
      method: 'wall span through operation 20, including prior persistence and incremental logging, multiplied by 236/20',
      lastLabel: token.operation.label, comparisonStatementsChanged: false };
    writeFileSync(config.output.replace(/\.json$/u, '-first-20-runtime-projection.json'),
      JSON.stringify(projection, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify({ first20Projection: projection }));
    if (projection.status === 'STOP') throw new Error('FIRST_20_RUNTIME_PROJECTION_EXCEEDS_30_MINUTES');
  } };
}
