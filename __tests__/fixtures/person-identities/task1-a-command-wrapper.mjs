import { createRequire, syncBuiltinESMExports } from 'node:module';
import { appendFileSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { loadBaselineBinding, requireBaselineBindingArgument } from './task1-baseline-binding.mjs';

export function wrapperConfiguration(argv) {
  const baselineBindingPath = requireBaselineBindingArgument(argv);
  const binding = loadBaselineBinding(baselineBindingPath);
  return { baselineBindingPath, commandLedger: binding.runs.approvedA.commandLedger };
}

export async function main(argv) {
  const { commandLedger } = wrapperConfiguration(argv);
  if ('PERSON_TASK1_COHORT_GATE' in process.env) throw new Error('COHORT_GATE_MUST_REMAIN_ABSENT');
  writeFileSync(commandLedger, '', { flag: 'wx' });
  const childProcess = createRequire(import.meta.url)('node:child_process');
  const stringifyOutput = value => value === undefined || value === null ? null : String(value);
  let sequence = 0;
  for (const method of ['execFileSync', 'spawnSync']) {
    const original = childProcess[method];
    childProcess[method] = (...args) => {
      if (args[0] !== '/usr/bin/docker') return original(...args);
      const commandIndex = ++sequence, options = args[2] ?? {};
      const startedAtUtc = new Date().toISOString(), monotonicStart = performance.now();
      const common = { commandIndex, method, command: [args[0], ...args[1]], startedAtUtc,
        stdinSql: stringifyOutput(options.input), encoding: options.encoding ?? null,
        timeout: options.timeout ?? null, maxBuffer: options.maxBuffer ?? null };
      appendFileSync(commandLedger, JSON.stringify({ ...common, event: 'STARTED' }) + '\n');
      try {
        const result = original(...args);
        appendFileSync(commandLedger, JSON.stringify({ ...common, event: 'FINISHED',
          completedAtUtc: new Date().toISOString(), elapsedMs: performance.now() - monotonicStart,
          exitCode: method === 'spawnSync' ? result.status : 0,
          stdout: stringifyOutput(method === 'spawnSync' ? result.stdout : result),
          stderr: method === 'spawnSync' ? stringifyOutput(result.stderr) : null,
          stderrRecorded: method === 'spawnSync',
          error: method === 'spawnSync' ? result.error?.message ?? null : null }) + '\n');
        return result;
      } catch (error) {
        appendFileSync(commandLedger, JSON.stringify({ ...common, event: 'FAILED',
          completedAtUtc: new Date().toISOString(), elapsedMs: performance.now() - monotonicStart,
          exitCode: error.status ?? null, stdout: stringifyOutput(error.stdout),
          stderr: stringifyOutput(error.stderr), error: String(error) }) + '\n');
        throw error;
      }
    };
  }
  syncBuiltinESMExports();
  await import('./run-cohort-capture.mts');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main(process.argv.slice(2));
}
