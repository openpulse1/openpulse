import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { createQueryLatencyMonitor } from './task1-capture-telemetry';

const evidenceRoot = '/home/lunga/openpulse-evidence-private/main-reconcile-20261108/tree/__tests__/fixtures/person-identities/stall-probe-approved-20261020';
const target = { container: 'openpulse-entity-task1-stall-head-approved-20261020', database: 'task1_stall_head_approved_20261020' };
const docker = ['--host', 'unix:///var/run/docker.sock'];
const frozenDumpHash = '64a7139ef414023459aa5d5da4a12c7698207d98665508ea20330219372cc0b1';
const pinnedHead = 'ba7ace63296bf3b9a5f600ac443a876e335c59ad';
const sql = "SELECT to_jsonb(public.load_entity_query_context_v2(p_names => ARRAY[]::text[],p_words => ARRAY[]::text[],p_archive_versions => ARRAY['6b77c7485ad2d32187c9d1920d79790dfbaab26a2b0e44f0f751a2fd2ff90c0d','962131368038adc0b4b7eec963daf2e23cd9bcdd946604e70dedda36b7c86b78']::text[],p_entity_ids => ARRAY['b10b1a4a-a995-8a80-a83d-6c9e7456d7b5']::text[]))";
const nativeClock = Date.now;
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const utc = () => new Date(nativeClock()).toISOString();
const commandLedger = join(evidenceRoot, 'probe-commands.jsonl');
const measurementsFile = join(evidenceRoot, 'probe-measurements.jsonl');
const summaryFile = join(evidenceRoot, 'probe-summary.json');
const rawLogFile = join(evidenceRoot, 'probe-postgresql.log');
type Trace = Parameters<ReturnType<typeof createQueryLatencyMonitor>['afterQuery']>[0];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
let commandIndex = 0;
function command(args: string[], input?: string, parse?: (output: string) => void) {
  const index = ++commandIndex;
  const startedAtUtc = utc(), monotonicStart = performance.now();
  appendFileSync(commandLedger, JSON.stringify({ event: 'STARTED', commandIndex: index, command: args,
    startedAtUtc, stdinSha256: input === undefined ? null : hash(input), stdinSql: input ?? null }) + '\n');
  const result = spawnSync('/usr/bin/docker', [...docker, ...args], { input, encoding: 'utf8', maxBuffer: 64_000_000 });
  let error = result.error?.message ?? (result.status !== 0 ? 'DOCKER_COMMAND_FAILED:' + result.status : null);
  if (error === null && parse) {
    try { parse(result.stdout); } catch (failure) { error = errorMessage(failure); }
  }
  const completedAtUtc = utc(), elapsedMs = performance.now() - monotonicStart;
  const record = { event: 'FINISHED', commandIndex: index, command: ['/usr/bin/docker', ...docker, ...args],
    startedAtUtc, completedAtUtc, elapsedMs, stdinSha256: input === undefined ? null : hash(input),
    stdinSql: input ?? null, exitCode: result.status, signal: result.signal, error,
    stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  appendFileSync(commandLedger, JSON.stringify(record) + '\n');
  return record;
}

function containerClock() {
  const result = command(['exec', target.container, 'date', '-u', '+%Y-%m-%dT%H:%M:%SZ']);
  if (result.error) throw new Error(result.error);
  const containerUtc = result.stdout.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(containerUtc)
    || !Number.isFinite(Date.parse(containerUtc))) throw new Error('CONTAINER_CLOCK_INVALID');
  return { hostStartedAtUtc: result.startedAtUtc, hostCompletedAtUtc: result.completedAtUtc, containerUtc,
    containerClockPrecision: 'one-second resolution',
    containerMinusHostStartMs: Date.parse(containerUtc) - Date.parse(result.startedAtUtc),
    containerMinusHostEndMs: Date.parse(containerUtc) - Date.parse(result.completedAtUtc),
    commandIndex: result.commandIndex };
}

function statementGap(observedAt: string | null, jsStartedAt: string): number | null {
  if (observedAt === null || !Number.isFinite(Date.parse(observedAt))) return null;
  const fraction = /\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/u.exec(observedAt)?.[1] ?? '';
  return Date.parse(observedAt) - Date.parse(jsStartedAt) + Number(fraction.padEnd(6, '0').slice(3, 6)) / 1000;
}

function statistics(values: number[]) {
  const sorted = [...values].sort((left, right) => left - right);
  if (!sorted.length) return { count: 0, maximum: null, p95: null };
  return { count: sorted.length, maximum: sorted.at(-1), p95: sorted[Math.ceil(0.95 * sorted.length) - 1] };
}

function association(rows: Array<{ x: number; y: number }>) {
  if (rows.length < 2) return { count: rows.length, pearsonR: null, slope: null };
  const xMean = rows.reduce((total, row) => total + row.x, 0) / rows.length;
  const yMean = rows.reduce((total, row) => total + row.y, 0) / rows.length;
  const cross = rows.reduce((total, row) => total + (row.x - xMean) * (row.y - yMean), 0);
  const xSquare = rows.reduce((total, row) => total + (row.x - xMean) ** 2, 0);
  const ySquare = rows.reduce((total, row) => total + (row.y - yMean) ** 2, 0);
  return { count: rows.length, pearsonR: xSquare && ySquare ? cross / Math.sqrt(xSquare * ySquare) : null,
    slope: xSquare ? cross / xSquare : null };
}

function validateClone() {
  const receipt = z.object({ version: z.literal('task1-pre-a-stall-clone-v1'), status: z.literal('PASS'),
    container: z.literal(target.container), database: z.literal(target.database),
    containerId: z.string().regex(/^[a-f0-9]{64}$/u), head: z.literal(pinnedHead),
    dumpSha256: z.literal(frozenDumpHash), migrationApplied: z.literal(false), recordsMatch: z.literal(true),
    maximumRpcCalls: z.literal(50), fullCaptureAuthorised: z.literal(false) })
    .parse(JSON.parse(readFileSync(join(evidenceRoot, 'clone-creation.json'), 'utf8')) as unknown);
  const result = command(['inspect', target.container]);
  if (result.error) throw new Error(result.error);
  const info = z.array(z.object({ Id: z.literal(receipt.containerId),
    State: z.object({ Running: z.literal(true) }),
    HostConfig: z.object({ NetworkMode: z.literal('none'), Binds: z.null(), PortBindings: z.record(z.string(), z.unknown()),
      Tmpfs: z.record(z.string(), z.string()) }), Mounts: z.array(z.unknown()).length(0),
    Config: z.object({ Labels: z.record(z.string(), z.string()) }) })).length(1).parse(JSON.parse(result.stdout) as unknown)[0];
  if (Object.keys(info.HostConfig.PortBindings).length || !('/var/lib/postgresql/data' in info.HostConfig.Tmpfs)
    || info.Config.Labels['openpulse.phase37-stall-probe'] !== '20261020') throw new Error('EXCLUSIVE_UNMIGRATED_PROBE_CLONE_REQUIRED');
  return receipt;
}

function main() {
  for (const path of [join(evidenceRoot, 'probe-start.json'), commandLedger, measurementsFile, summaryFile, rawLogFile]) {
    if (existsSync(path)) throw new Error('SECOND_PROBE_REQUIRES_SEPARATE_FOUNDER_APPROVAL');
  }
  if ('PERSON_TASK1_COHORT_GATE' in process.env || 'PERSON_TASK1_CLOCK_DIFF_APPROVAL' in process.env) {
    throw new Error('FULL_CAPTURE_FLAGS_MUST_REMAIN_ABSENT');
  }
  const deadlineUtc = '2026-10-23T14:06:03.577Z', checkedAtUtc = utc();
  const remainingSeconds = (Date.parse(deadlineUtc) - Date.parse(checkedAtUtc)) / 1000;
  if (remainingSeconds <= 25_200) throw new Error('FROZEN_DEADLINE_RESERVATION_NO_GO');
  const historical = z.object({ sourceSha256: z.literal('a4e9089f5c737e07136c5e2750c906702be4481abe981f808c6dd03f0db43441'),
    allSqlCallsInsideFailingOperation: z.array(z.object({ traceIndex: z.literal(876),
      name: z.literal('load_entity_query_context_v2'), kind: z.literal('rpc'), sql: z.literal(sql) })).length(1) })
    .parse(JSON.parse(readFileSync('/home/lunga/openpulse-evidence/phase37-task1-a-preflight-20261020/failed-ncc-trace-analysis.json', 'utf8')) as unknown);
  writeFileSync(join(evidenceRoot, 'probe-start.json'), JSON.stringify({ checkedAtUtc, target,
    maximumRpcCalls: 50, stopOnGapAboveMs: 1000, historicalTraceSha256: historical.sourceSha256,
    exactSqlSha256: hash(sql), secondProbeAuthorised: false, fullCaptureAuthorised: false }) + '\n', { flag: 'wx' });
  const receipt = validateClone();
  const monitor = createQueryLatencyMonitor(target, record => {
    appendFileSync(commandLedger, JSON.stringify({ ...record, event: 'FINISHED',
      commandIndex: ++commandIndex, kind: 'incremental-log-read' }) + '\n');
  });
  function call(index: number) {
    const clocksAtStart = containerClock();
    monitor.assertNoLatencyFailure();
    if (Date.now !== nativeClock) throw new Error('NATIVE_JAVASCRIPT_CLOCK_REQUIRED');
    const item: Trace = { queryId: 'task1-query-' + String(index).padStart(6, '0'), kind: 'rpc',
      name: 'load_entity_query_context_v2', method: 'POST', sql, readOnly: true, startedAt: '', completedAt: '' };
    const execution = command(['exec', '-i', '-e', 'PGAPPNAME=' + item.queryId,
      '-e', 'PGOPTIONS=-c log_statement=all -c log_min_duration_statement=0', target.container,
      'psql', '-X', '-qAt', '-h', '/var/run/postgresql', '-U', 'postgres', '-d', target.database,
      '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose'],
    'BEGIN READ ONLY;SET LOCAL ROLE service_role;' + sql + ';ROLLBACK;',
    output => { item.result = JSON.parse(output.trim()) as unknown; });
    item.startedAt = execution.startedAtUtc; item.completedAt = execution.completedAtUtc;
    let error = execution.error;
    if (error) item.error = { code: 'LOCAL_SQL_ERROR', message: error };
    try { monitor.afterQuery(item); } catch (failure) { error = errorMessage(failure); }
    const parsed = z.object({ observedAt: z.string() }).safeParse(item.result);
    const observedAt = parsed.success ? parsed.data.observedAt : null;
    const exactStatementGapMs = statementGap(observedAt, item.startedAt);
    if (exactStatementGapMs === null) error ??= 'EXACT_STATEMENT_TIMESTAMP_MISSING';
    if (exactStatementGapMs !== null && exactStatementGapMs > 1000) error ??= 'EXACT_STATEMENT_START_LATENCY_LIMIT_EXCEEDED';
    const clocksAtEnd = containerClock();
    const row = { callIndex: index, queryId: item.queryId, status: error ? 'STOP' : 'MEASURED',
      sql, sqlSha256: hash(sql), readOnly: true, jsStartedAt: item.startedAt, jsCompletedAt: item.completedAt,
      hostClockAtStartUtc: item.startedAt, hostClockAtEndUtc: item.completedAt, clocksAtStart, clocksAtEnd,
      jsStartToSqlStartMs: item.nativeTiming?.jsStartToSqlStartMs ?? null,
      nativeSqlDurationMs: item.nativeTiming?.sqlDurationMs ?? null, javaScriptElapsedMs: execution.elapsedMs,
      postgresLogBytes: item.nativeTiming?.postgresLogBytes ?? null,
      incrementalLogReadBytes: item.nativeTiming?.incrementalLogReadBytes ?? null,
      nativeTiming: item.nativeTiming ?? null, statementTimestamp: observedAt,
      jsStartToStatementTimestampMs: exactStatementGapMs,
      resultSha256: hash(execution.stdout.trim()), commandIndex: execution.commandIndex,
      error, latencyDiagnostic: item.latencyDiagnostic ?? null };
    appendFileSync(measurementsFile, JSON.stringify(row) + '\n');
    console.log(JSON.stringify({ callIndex: index, status: row.status, jsStartToSqlStartMs: row.jsStartToSqlStartMs,
      nativeSqlDurationMs: row.nativeSqlDurationMs, postgresLogBytes: row.postgresLogBytes }));
    return row;
  }
  const rows: ReturnType<typeof call>[] = [];
  let executionError: string | null = null;
  try {
    for (let index = 1; index <= 50; index++) {
      const row = call(index); rows.push(row);
      if (row.error) break;
    }
  } catch (failure) { executionError = errorMessage(failure); }
  // One final log archive supports independent offline verification of the incremental measurements.
  const log = command(['logs', target.container]);
  writeFileSync(rawLogFile, log.stdout + log.stderr, { flag: 'wx' });
  if (log.error) executionError ??= log.error;
  const gaps = rows.flatMap(row => row.jsStartToSqlStartMs === null ? [] : [row.jsStartToSqlStartMs]);
  const nativeDurations = rows.flatMap(row => row.nativeSqlDurationMs === null ? [] : [row.nativeSqlDurationMs]);
  const exactGaps = rows.flatMap(row => row.jsStartToStatementTimestampMs === null ? [] : [row.jsStartToStatementTimestampMs]);
  const measured = rows.filter((row): row is typeof row & { jsStartToSqlStartMs: number; postgresLogBytes: number } =>
    row.jsStartToSqlStartMs !== null && row.postgresLogBytes !== null);
  const summary = { status: rows.length === 50 && rows.every(row => !row.error) && !executionError ? 'MEASURED' : 'STOPPED',
    target, containerId: receipt.containerId, callsRequested: 50, callsRecorded: rows.length,
    perQueryGapLimitMs: 1000, perQueryGapMs: statistics(gaps), nativeSqlDurationMs: statistics(nativeDurations),
    preciseStatementGapMs: statistics(exactGaps), javaScriptElapsedMs: statistics(rows.map(row => row.javaScriptElapsedMs)),
    logReadElapsedMs: statistics(rows.flatMap(row => row.nativeTiming ? [row.nativeTiming.logReadElapsedMs] : [])),
    gapVersusCallIndex: association(measured.map(row => ({ x: row.callIndex, y: row.jsStartToSqlStartMs }))),
    gapVersusLogKib: association(measured.map(row => ({ x: row.postgresLogBytes / 1024, y: row.jsStartToSqlStartMs }))),
    percentileMethod: 'nearest rank: sorted[ceil(0.95 * n) - 1]',
    timestampPrecision: 'native PostgreSQL log start timestamps have millisecond precision; observedAt retains statement microseconds',
    clockInterpretation: 'container date uses one-second resolution and is bracketed by host start/end timestamps at both ends of each call; native PostgreSQL timestamps are recorded separately',
    logReading: 'one full cursor seed before RPCs, then Docker logs --timestamps --since with a nanosecond cursor and inclusive-boundary occurrence counts; one full archive after the loop',
    logSizeDefinition: 'cumulative UTF-8 PostgreSQL/Docker payload bytes, including the initial seed and excluding Docker timestamp prefixes; not the Docker JSON-file allocation',
    queryTextByteIdenticalToHistorical: rows.every(row => row.sql === sql), exactSqlSha256: hash(sql),
    setup: 'frozen restore and read-only records/catalog/clock verification; no NCC RPC warm-up or application reader callbacks',
    causeLimit: 'one bounded direct-transport probe cannot identify the cause of the historical stall or isolate call index from growing log size',
    executionError, stoppedCall: rows.find(row => row.error)?.callIndex ?? null, fullCaptureRun: false,
    migrationApplied: false, candidateCloneCreated: false, secondProbeRun: false,
    checkedAtUtc, deadlineUtc, preflightRemainingSeconds: remainingSeconds, completedAtUtc: utc(),
    measurementsFile, commandLedger, rawLogFile };
  writeFileSync(summaryFile, JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(summary));
  if (summary.status !== 'MEASURED') process.exitCode = 1;
}

main();
