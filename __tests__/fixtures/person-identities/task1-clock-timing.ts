import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';

const frozenRoot = '/home/lunga/openpulse-evidence/phase37-task1-regenerated-baseline-20261018';
const evidenceRoot = '/home/lunga/openpulse-evidence/phase37-task1-clock-review-20261019';
const runnerDirectory = join(evidenceRoot, 'head-reader-runner');
const frozenOutputsHash = 'b2fac4944ff0588072e052c6340612100be83b6e7d012050f1294971cfa3180a';
const expectedSerializationHash = '6417c3bd1b00b7cbec68ede7659dd282a00f85c7bd429d62fb3cb302b9d55ef8';
const nccId = 'b10b1a4a-a995-8a80-a83d-6c9e7456d7b5';
const nccKey = 'f4353888a3ee2f2401692a80b50b2ff4bf1e0c3dbfeef5a12800d1f074b96d81';
const label = nccKey + ':snapshot_connection_reader';
const archiveVersions = [
  '962131368038adc0b4b7eec963daf2e23cd9bcdd946604e70dedda36b7c86b78',
  '6b77c7485ad2d32187c9d1920d79790dfbaab26a2b0e44f0f751a2fd2ff90c0d',
] as const;
const target = { container: 'openpulse-entity-task1-clocktiming-20261019', database: 'task1_clocktiming_20261019' } as const;
function hash(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }

/** Generates one timing entrypoint; preparation does not construct a transport or execute SQL. */
export function prepareTask1ClockTimingRunner(inputRunnerRoot: string) {
  const runnerRoot = resolve(inputRunnerRoot);
  if (runnerRoot !== runnerDirectory || !existsSync(runnerRoot)) throw new Error('PREPARED_HEAD_CLOCK_RUNNER_REQUIRED');
  const frozenFile = join(frozenRoot, 'cohort-reader-outputs.json');
  const frozenBytes = readFileSync(frozenFile);
  if (hash(frozenBytes) !== frozenOutputsHash) throw new Error('FROZEN_OUTPUT_HASH_CHANGED');
  const frozen = z.object({ status: z.literal('CAPTURED'),
    cohort: z.array(z.object({ entityId: z.string(), identityKey: z.string(), name: z.string() })),
    outputs: z.array(z.object({ label: z.string(), serialization: z.string(), sha256: z.string() })).length(236),
  }).parse(JSON.parse(frozenBytes.toString('utf8')) as unknown);
  const identity = frozen.cohort.find(row => row.identityKey === nccKey);
  const expected = frozen.outputs.find(row => row.label === label);
  if (!identity || identity.entityId !== nccId || identity.name !== 'National Coloured Congress'
    || !expected || expected.sha256 !== expectedSerializationHash || hash(expected.serialization) !== expectedSerializationHash) {
    throw new Error('FROZEN_NCC_SNAPSHOT_EXPECTATION_CHANGED');
  }
  const entrypoint = join(runnerRoot, 'run-clock-timing.mts');
  const output = join(evidenceRoot, 'head-ncc-clock-timing.json');
  const postgresLogOutput = join(evidenceRoot, 'head-ncc-postgres-native-timing.log');
  const constants = 'const config = ' + JSON.stringify({ target, output, postgresLogOutput, frozenFile, frozenOutputsHash,
    expectedSerializationHash, label, nccId, nccKey, archiveVersions }) + ' as const;\n';
  const source = String.raw`import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { createLocalSqlTransport } from './local-sql-transport';
import { createEntityEvidenceRepository } from './lib/entities/repository';
` + constants + String.raw`
if (process.env.PERSON_TASK1_CLOCK_TIMING !== 'founder-approved-three-unmigrated-trials') throw new Error('THREE_UNMIGRATED_TIMING_TRIALS_REQUIRED');
if (existsSync(config.output) || existsSync(config.postgresLogOutput)) throw new Error('CLOCK_TIMING_OUTPUT_ALREADY_EXISTS');
delete process.env.ENTITY_APPOINTMENTS_ENABLED;
delete process.env.ENTITY_TENURE_EVIDENCE_ENABLED;
const nativeClock = Date.now;
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const frozenBytes = readFileSync(config.frozenFile);
if (hash(frozenBytes) !== config.frozenOutputsHash) throw new Error('FROZEN_OUTPUT_HASH_CHANGED');
const frozen = z.object({ outputs: z.array(z.object({ label: z.string(), serialization: z.string(), sha256: z.string() })).length(236) })
  .parse(JSON.parse(frozenBytes.toString('utf8')) as unknown);
const expected = frozen.outputs.find(row => row.label === config.label);
if (!expected || expected.sha256 !== config.expectedSerializationHash || hash(expected.serialization) !== config.expectedSerializationHash) {
  throw new Error('FROZEN_NCC_SNAPSHOT_EXPECTATION_CHANGED');
}
const transport = createLocalSqlTransport(config.target);
const traceSchema = z.array(z.object({ queryId: z.string().min(1), kind: z.enum(['rpc', 'table', 'read-sql']),
  name: z.string(), method: z.string(), sql: z.string(), readOnly: z.literal(true),
  startedAt: z.string(), completedAt: z.string() }).passthrough());
type Trace = z.infer<typeof traceSchema>[number];
type Operation = { jsStartedMillis: number; jsCompletedMillis: number; jsStartedAt: string; jsCompletedAt: string; elapsedMs: number };
type Trial = { trial: number; operation: Operation; prefetch: Operation | null; lookup: Operation | null;
  serialization: string | null; serializationSha256: string | null; frozenSerializationMatches: boolean;
  value: unknown; error: { name: string; message: string } | null; sqlTrace: Trace[] };
const trials: Trial[] = [];
let setup: { method: string; measured: false; operation: Operation; sqlTrace: Trace[] } | null = null;
let executionError: { name: string; message: string } | null = null;
function errorDetail(error: unknown) {
  return { name: error instanceof Error ? error.name : 'UnknownError', message: error instanceof Error ? error.message : String(error) };
}
function started() { return { millis: nativeClock(), performance: performance.now() }; }
function completed(start: ReturnType<typeof started>): Operation {
  const millis = nativeClock();
  return { jsStartedMillis: start.millis, jsCompletedMillis: millis, jsStartedAt: new Date(start.millis).toISOString(),
    jsCompletedAt: new Date(millis).toISOString(), elapsedMs: performance.now() - start.performance };
}
const setupStart = started(), setupTraceStart = transport.trace.length;
try {
  const source = await createEntityEvidenceRepository(transport.db).loadIdentitySource(config.nccKey);
  if (!source) throw new Error('NCC_SETUP_SOURCE_MISSING');
  setup = { method: 'unmeasured HEAD loadIdentitySource(NCC identityKey) validates both immutable register archives',
    measured: false, operation: completed(setupStart), sqlTrace: traceSchema.parse(transport.trace.slice(setupTraceStart)) };
  for (let trial = 1; trial <= 3; trial++) {
    const repository = createEntityEvidenceRepository(transport.db);
    const operationStart = started(), traceStart = transport.trace.length;
    let prefetch: Operation | null = null, lookup: Operation | null = null;
    let value: unknown = null, serialization: string | null = null, error: Trial['error'] = null;
    try {
      if (Date.now !== nativeClock) throw new Error('NATIVE_JAVASCRIPT_CLOCK_REQUIRED');
      const prefetchStart = started();
      await repository.prefetchQuery('', undefined, [config.nccId]);
      prefetch = completed(prefetchStart);
      const lookupStart = started();
      value = await repository.connectionReader().lookupEntityEvidence(config.nccId, 50);
      lookup = completed(lookupStart);
      const serialized = JSON.stringify(value);
      if (serialized === undefined) throw new Error('NON_JSON_NCC_READER_OUTPUT');
      serialization = serialized;
      if (Date.now !== nativeClock) throw new Error('JAVASCRIPT_CLOCK_CHANGED_DURING_TRIAL');
      if (serialization !== expected.serialization) throw new Error('FROZEN_NCC_SNAPSHOT_SERIALIZATION_MISMATCH');
    } catch (failure) { error = errorDetail(failure); }
    trials.push({ trial, operation: completed(operationStart), prefetch, lookup, serialization,
      serializationSha256: serialization === null ? null : hash(serialization),
      frozenSerializationMatches: serialization === expected.serialization,
      value, error, sqlTrace: traceSchema.parse(transport.trace.slice(traceStart)) });
    if (error || serialization !== expected.serialization) break;
  }
} catch (error) {
  executionError = errorDetail(error);
  if (!setup) setup = { method: 'unmeasured HEAD loadIdentitySource(NCC identityKey) failed',
    measured: false, operation: completed(setupStart), sqlTrace: traceSchema.parse(transport.trace.slice(setupTraceStart)) };
}

// Collect logs once after three trials or the first failed reader or serialization gate.
const logRead = spawnSync('/usr/bin/docker', ['--host', 'unix:///var/run/docker.sock', 'logs', config.target.container],
  { encoding: 'utf8', maxBuffer: 64_000_000 });
const rawPostgresLog = (logRead.stdout ?? '') + (logRead.stderr ?? '');
writeFileSync(config.postgresLogOutput, rawPostgresLog, { flag: 'wx' });
type LogRecord = { sqlTimestamp: string; queryId: string; backendPid: string; message: string; line: number };
type NativeStatement = { statement: string; sqlStartedAt: string; sqlCompletedAt: string | null; sqlDurationMs: number | null;
  backendPid: string; statementLogLine: number; durationLogLine: number | null };
const records: LogRecord[] = [];
for (const [index, line] of rawPostgresLog.split('\n').entries()) {
  const match = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)? UTC)\|(\d+)\|([^|]*)\|(.*)$/u.exec(line);
  if (match) {
    const sqlTimestamp = match[1].slice(0, -4).replace(' ', 'T') + 'Z';
    if (!Number.isFinite(Date.parse(sqlTimestamp))) throw new Error('POSTGRES_LOG_TIMESTAMP_INVALID');
    records.push({ sqlTimestamp, backendPid: match[2], queryId: match[3], message: match[4], line: index + 1 });
  } else if (line && records.length) records[records.length - 1].message += '\n' + line;
}
const nativeStatements = new Map<string, NativeStatement[]>();
for (const record of records) {
  if (!record.queryId.startsWith('task1-query-')) continue;
  const statements = nativeStatements.get(record.queryId) ?? [];
  const statement = /^\s*LOG:\s+statement: ([\s\S]*)$/u.exec(record.message);
  const duration = /^\s*LOG:\s+duration:\s+([0-9]+(?:\.[0-9]+)?) ms(?:\s+statement: ([\s\S]*))?$/u.exec(record.message);
  if (statement) statements.push({ statement: statement[1], sqlStartedAt: record.sqlTimestamp, sqlCompletedAt: null,
    sqlDurationMs: null, backendPid: record.backendPid, statementLogLine: record.line, durationLogLine: null });
  if (duration) {
    const pending = statements.at(-1);
    if (!pending || pending.sqlCompletedAt !== null || duration[2] && pending.statement !== duration[2]) {
      throw new Error('POSTGRES_DURATION_WITHOUT_MATCHING_START:' + record.queryId);
    }
    pending.sqlDurationMs = Number(duration[1]);
    pending.sqlCompletedAt = record.sqlTimestamp;
    pending.durationLogLine = record.line;
  }
  nativeStatements.set(record.queryId, statements);
}
const validationErrors: string[] = [];
function enrichTrace(trace: Trace[], operation: Operation, readerPath: string) {
  return trace.map(item => {
    const statements = nativeStatements.get(item.queryId) ?? [];
    const main = statements.filter(statement => statement.statement === item.sql || statement.statement === item.sql + ';');
    if (main.length !== 1 || main[0].sqlDurationMs === null || main[0].sqlCompletedAt === null) {
      validationErrors.push('EXACT_NATIVE_SQL_DURATION_MISSING:' + item.queryId);
    }
    const selected = main.length === 1 ? main[0] : null;
    const parsedResult = z.object({ observedAt: z.string() }).passthrough().safeParse(item.result);
    const observedAt = parsedResult.success ? parsedResult.data.observedAt : null;
    return { ...item, readerPath: readerPath + ' > ' + item.name, sqlDurationSource: 'PostgreSQL log duration',
      sqlDurationMs: selected?.sqlDurationMs ?? null, sqlStartedAt: selected?.sqlStartedAt ?? null,
      sqlCompletedAt: selected?.sqlCompletedAt ?? null,
      jsStartToSqlStartMs: selected ? Date.parse(selected.sqlStartedAt) - Date.parse(item.startedAt) : null,
      snapshotObservedAt: observedAt,
      jsRequestToSnapshotObservedAtMs: observedAt ? Date.parse(observedAt) - Date.parse(item.startedAt) : null,
      snapshotObservedAtToJsCompletionMs: observedAt ? Date.parse(item.completedAt) - Date.parse(observedAt) : null,
      operationStartToSnapshotObservedAtMs: observedAt ? Date.parse(observedAt) - operation.jsStartedMillis : null,
      operationCompletionSnapshotAgeMs: observedAt ? operation.jsCompletedMillis - Date.parse(observedAt) : null,
      operationStartToSqlStartMs: selected ? Date.parse(selected.sqlStartedAt) - operation.jsStartedMillis : null,
      nativeStatements: statements,
      transactionStatements: statements.filter(statement => statement !== selected) };
  });
}
const measuredPrefetchSql = trials.map(trial => trial.sqlTrace.filter(item => item.kind === 'rpc' && item.name === 'load_entity_query_context_v2'));
if (trials.length !== 3 || measuredPrefetchSql.some(items => items.length !== 1)) validationErrors.push('EXACT_THREE_PREFETCH_QUERIES_REQUIRED');
const queries = measuredPrefetchSql.flat().map(item => item.sql);
if (new Set(queries).size !== 1) validationErrors.push('MEASURED_PREFETCH_SQL_CHANGED_BETWEEN_TRIALS');
for (const sql of queries) {
  if (!config.archiveVersions.every(version => sql.includes("'" + version + "'"))) validationErrors.push('BOTH_WARM_ARCHIVE_VERSIONS_REQUIRED');
}
if (Date.now !== nativeClock) validationErrors.push('NATIVE_JAVASCRIPT_CLOCK_CHANGED');
if (logRead.status !== 0 || logRead.error) validationErrors.push('POSTGRES_LOG_READ_FAILED');
const enrichedSetup = setup ? { ...setup, sqlTrace: enrichTrace(setup.sqlTrace, setup.operation, 'unmeasured HEAD NCC source setup') } : null;
type EnrichedTrace = ReturnType<typeof enrichTrace>[number];
function slowestQuery(trace: EnrichedTrace[]) {
  const slowest = trace.reduce<EnrichedTrace | null>((prior, item) =>
    item.sqlDurationMs !== null && (prior?.sqlDurationMs === null || prior?.sqlDurationMs === undefined
      || item.sqlDurationMs > prior.sqlDurationMs) ? item : prior, null);
  return slowest ? { queryId: slowest.queryId, readerPath: slowest.readerPath, sql: slowest.sql,
    sqlDurationMs: slowest.sqlDurationMs, sqlDurationSource: slowest.sqlDurationSource,
    sqlStartedAt: slowest.sqlStartedAt, sqlCompletedAt: slowest.sqlCompletedAt,
    operationStartToSnapshotObservedAtMs: slowest.operationStartToSnapshotObservedAtMs,
    operationCompletionSnapshotAgeMs: slowest.operationCompletionSnapshotAgeMs,
    operationStartToSqlStartMs: slowest.operationStartToSqlStartMs } : null;
}
const enrichedTrials = trials.map(trial => {
  const sqlTrace = enrichTrace(trial.sqlTrace, trial.operation, 'HEAD NCC snapshot trial ' + trial.trial);
  return { ...trial, sqlTrace, slowestQuery: slowestQuery(sqlTrace) };
});
const failedTrial = trials.some(trial => trial.error !== null || !trial.frozenSerializationMatches);
const report = { status: executionError || failedTrial || validationErrors.length ? 'FAILED' : 'MEASURED', target: config.target,
  operation: 'HEAD NCC prefetchQuery followed by snapshot lookupEntityEvidence(entityId, 50)',
  trialCount: trials.length, applicationRepository: 'fresh repository for each measured trial; one shared SQL transport',
  cacheState: 'both module-global immutable register archives validated by the separately recorded unmeasured HEAD source read; no fourth timing trial',
  javaScriptClock: 'native Date.now throughout; performance.now elapsed durations; no frozen clock',
  postgresTiming: 'unchanged SQL; PostgreSQL statement log timestamps and native duration, not Docker process elapsed',
  timestampPrecision: 'PostgreSQL log prefix timestamps have millisecond precision; native duration is separately reported',
  offsetInterpretation: 'request-to-SQL and observedAt offsets include transport and scheduling; they are not pure clock skew',
  rawLogCollection: 'one docker logs call after three trials or the first failure; stdout then stderr retained without content changes',
  expected: { label: config.label, serialization: expected.serialization, sha256: expected.sha256 },
  fieldsStripped: false, arrayOrderNormalized: false, measuredSqlByteIdentical: new Set(queries).size === 1,
  setup: enrichedSetup, setupSqlTrace: enrichedSetup?.sqlTrace ?? [], trials: enrichedTrials,
  slowestMeasuredQuery: slowestQuery(enrichedTrials.flatMap(trial => trial.sqlTrace)), executionError, validationErrors,
  allSqlReadOnly: transport.trace.every(item => item.readOnly), postgresLogOutput: config.postgresLogOutput };
writeFileSync(config.output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ status: report.status, trialCount: trials.length,
  matchesFrozen: trials.map(trial => trial.frozenSerializationMatches), output: config.output, validationErrors }));
if (report.status === 'FAILED') process.exitCode = 1;
`;
  writeFileSync(entrypoint, source, { flag: 'wx' });
  return { status: 'PREPARED_ONLY' as const, entrypoint, output, postgresLogOutput, generatedEntrypointSha256: hash(source),
    expectedSerializationSha256: expectedSerializationHash, expectedSerialization: expected.serialization,
    expectedLabel: label, target, noDatabaseOperationPerformed: true, measuredTrials: 3, unmeasuredSetup: 'HEAD loadIdentitySource(NCC identityKey)' };
}
