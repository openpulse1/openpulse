import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { loadBaselineBinding, requireBaselineBindingArgument } from './task1-baseline-binding.mjs';
import { loadSqlCoverage, type ResultTimingCoverage } from './task1-sql-coverage.mjs';

interface SqlTrace {
  queryId: string;
  kind: 'rpc' | 'table' | 'read-sql';
  name: string;
  method: string;
  sql: string;
  readOnly: boolean;
  startedAt: string;
  completedAt: string;
  result?: unknown;
  error?: { code: string; message: string };
  nativeTiming?: NativeQueryTiming;
  latencyDiagnostic?: QueryLatencyDiagnostic;
  resultTimingGate?: ResultTimingGate;
  completionTimingGate?: CompletionTimingGate;
}
interface CompletionTimingGate {
  status: 'GATED' | 'FAIL';
  jsCompletionElapsedMs: number | null;
  limitMs: 1500;
  source: 'JavaScript completedAt minus startedAt';
}
interface ResultTimingGate {
  status: 'GATED' | 'EXEMPT';
  sqlSha256: string;
  source: 'SQL result observedAt' | 'explicit exact-SQL exemption';
  observedAt: string | null;
  jsStartToSqlStartMs: number | null;
  limitMs: 1000;
  exemptionReason: string | null;
}
interface QueryLatencyDiagnostic {
  code: 'SQL_START_TIMING_MISSING' | 'SQL_START_TIMING_INVALID' | 'SQL_START_LATENCY_LIMIT_EXCEEDED';
  queryId: string;
  jsStartedAt: string;
  sqlStartedAt: string | null;
  jsStartToSqlStartMs: number | null;
  limitMs: 1000;
  source: 'SQL result observedAt';
  details: string[];
}
class QueryLatencyError extends Error {
  constructor(readonly diagnostic: QueryLatencyDiagnostic) {
    super(diagnostic.code + ':' + diagnostic.queryId + ':' + diagnostic.jsStartToSqlStartMs);
    this.name = 'QueryLatencyError';
  }
}
interface NativeQueryTiming {
  sqlStartedAt: string;
  sqlCompletedAt: string;
  sqlDurationMs: number;
  jsStartToSqlStartMs: number;
  gapOverOneSecond: boolean;
  logReadElapsedMs: number;
  logCursorStart: string | null;
  logCursorEnd: string | null;
  postgresLogBytes: number;
  incrementalLogReadBytes: number;
  dockerLogReadBytes: number;
}
interface TelemetryTransport {
  trace: SqlTrace[];
  receipt: { containerId: string; timestamps: unknown; restoration: unknown };
  receiptFileSha256: string;
  dateProvenance: unknown;
  catalogPreflight: unknown;
}
interface TelemetryConfig {
  mode: 'head' | 'candidate';
  target: { container: string; database: string };
  output: string;
  rawLogOutput: string;
  captureOutput: string;
  comparisonOutput: string;
  attestationOutput: string;
  frozenFreezeReceipt: string;
  frozenDumpSha256: string;
  expectedLabels: string[];
  deadlineGate: { decision: 'GO'; checkedAtUtc: string; deadlineUtc: string; minimumReserveSeconds: number;
    reserveSeconds: number; marginSeconds: number; remainingSeconds: number; latestSafeStartUtc: string };
}
interface OperationTiming {
  label: string;
  readerPath: string;
  jsStartedMillis: number;
  jsStartedAt: string;
  jsCompletedMillis: number | null;
  jsCompletedAt: string | null;
  elapsedMs: number | null;
  exceededOneSecond: boolean | null;
  traceStart: number;
  traceEnd: number | null;
  status: 'RUNNING' | 'PASS' | 'FAIL';
  error: string | null;
}
type OperationToken = { operation: OperationTiming; monotonicStart: number };
interface LogRecord { sqlTimestamp: string; queryId: string; backendPid: string; message: string; line: number }
interface NativeStatement {
  statement: string;
  sqlStartedAt: string;
  sqlCompletedAt: string | null;
  sqlDurationMs: number | null;
  backendPid: string;
  statementLogLine: number;
  durationLogLine: number | null;
}
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
function parseNativeLog(rawLog: string, validationErrors: string[]): { records: LogRecord[]; native: Map<string, NativeStatement[]> } {
  const records: LogRecord[] = [];
  for (const [index, line] of rawLog.split('\n').entries()) {
    const match = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)? UTC)\|(\d+)\|([^|]*)\|(.*)$/u.exec(line);
    if (match) {
      const sqlTimestamp = match[1].slice(0, -4).replace(' ', 'T') + 'Z';
      if (!Number.isFinite(Date.parse(sqlTimestamp))) validationErrors.push('POSTGRES_LOG_TIMESTAMP_INVALID:' + (index + 1));
      records.push({ sqlTimestamp, backendPid: match[2], queryId: match[3], message: match[4], line: index + 1 });
    } else if (line && records.length) {
      if (!line.startsWith('\t')) {
        validationErrors.push('POSTGRES_LOG_CONTINUATION_INVALID:' + (index + 1));
      } else {
        records[records.length - 1].message += '\n' + line.slice(1);
      }
    }
  }
  const native = new Map<string, NativeStatement[]>();
  for (const record of records) {
    if (!record.queryId.startsWith('task1-query-')) continue;
    const statements = native.get(record.queryId) ?? [];
    const statement = /^\s*LOG:\s+statement: ([\s\S]*)$/u.exec(record.message);
    const duration = /^\s*LOG:\s+duration:\s+(\d+(?:\.\d+)?) ms(?:\s+statement: ([\s\S]*))?$/u.exec(record.message);
    if (statement) statements.push({ statement: statement[1], sqlStartedAt: record.sqlTimestamp, sqlCompletedAt: null,
      sqlDurationMs: null, backendPid: record.backendPid, statementLogLine: record.line, durationLogLine: null });
    if (duration) {
      const pending = statements.at(-1);
      if (!pending || pending.sqlCompletedAt !== null || duration[2] && pending.statement !== duration[2]) {
        validationErrors.push('POSTGRES_DURATION_WITHOUT_MATCHING_START:' + record.queryId + ':' + record.line);
      } else {
        pending.sqlDurationMs = Number(duration[1]);
        pending.sqlCompletedAt = record.sqlTimestamp;
        pending.durationLogLine = record.line;
      }
    }
    native.set(record.queryId, statements);
  }
  return { records, native };
}

type LogReadObserver = (record: { command: string[]; startedAtUtc: string; completedAtUtc: string;
  exitCode: number | null; signal: string | null; error: string | null; stdout: string; stderr: string }) => void;

/** Seeds one log cursor, then reads only new Docker log records with an inclusive boundary. */
export function createIncrementalPostgresLogReader(target: { container: string; database: string }, recordLogRead?: LogReadObserver) {
  let cursor: string | null = null;
  let cursorKey = '';
  let boundaryCounts = new Map<string, number>();
  let postgresLogBytes = 0;
  function read() {
    const since = cursor;
    const startedAtUtc = new Date().toISOString();
    const command = ['--host', 'unix:///var/run/docker.sock', 'logs', '--timestamps',
      ...(since === null ? [] : ['--since', since]), target.container];
    const logRead = spawnSync('/usr/bin/docker', command,
    { encoding: 'utf8', maxBuffer: 128_000_000 });
    recordLogRead?.({ command: ['/usr/bin/docker', ...command], startedAtUtc, completedAtUtc: new Date().toISOString(),
      exitCode: logRead.status, signal: logRead.signal, error: logRead.error?.message ?? null,
      stdout: logRead.stdout ?? '', stderr: logRead.stderr ?? '' });
    const payload: string[] = [];
    const seenAtBoundary = new Map<string, number>();
    let nextCursor = cursor, nextKey = cursorKey;
    let nextBoundary = new Map<string, number>();
    const errors: string[] = [];
    for (const [channel, content] of [['stdout', logRead.stdout ?? ''], ['stderr', logRead.stderr ?? '']]) {
      for (const line of content.split('\n')) {
        if (!line) continue;
        const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z (.*)$/u.exec(line);
        if (!match) { errors.push('DOCKER_LOG_TIMESTAMP_MISSING'); continue; }
        const stamp = match[1] + (match[2] ? '.' + match[2] : '') + 'Z';
        const key = match[1] + '.' + (match[2] ?? '').padEnd(9, '0') + 'Z';
        const identity = channel + '\0' + match[3];
        if (key > nextKey) { nextCursor = stamp; nextKey = key; nextBoundary = new Map(); }
        if (key === nextKey) nextBoundary.set(identity, (nextBoundary.get(identity) ?? 0) + 1);
        if (key < cursorKey) { errors.push('DOCKER_LOG_BEFORE_REQUESTED_CURSOR'); continue; }
        if (key === cursorKey) {
          const count = (seenAtBoundary.get(identity) ?? 0) + 1;
          seenAtBoundary.set(identity, count);
          if (count <= (boundaryCounts.get(identity) ?? 0)) continue;
        }
        payload.push(match[3] + '\n');
      }
    }
    const rawLog = payload.join('');
    const incrementalLogReadBytes = Buffer.byteLength(rawLog);
    if (nextCursor !== null) {
      cursor = nextCursor; cursorKey = nextKey;
      if (nextBoundary.size) boundaryCounts = nextBoundary;
    }
    postgresLogBytes += incrementalLogReadBytes;
    return { rawLog, status: logRead.status, signal: logRead.signal,
      error: logRead.error?.message ?? (errors.length ? errors.join(':') : null),
      logCursorStart: since, logCursorEnd: cursor, postgresLogBytes, incrementalLogReadBytes,
      dockerLogReadBytes: Buffer.byteLength(logRead.stdout ?? '') + Buffer.byteLength(logRead.stderr ?? '') };
  }
  const bootstrap = read();
  if (bootstrap.status !== 0 || bootstrap.error || bootstrap.logCursorEnd === null) {
    throw new Error('POSTGRES_LOG_CURSOR_INITIALIZATION_FAILED:' + (bootstrap.error ?? bootstrap.status));
  }
  return { read, bootstrap };
}

/** Each run must select one binding explicitly on its command line. */
function selectedBaselineBinding() {
  return loadBaselineBinding(requireBaselineBindingArgument(process.argv.slice(2)));
}

function coverageFor(item: SqlTrace, resultTimingCoverage: Map<string, ResultTimingCoverage>):
  { sqlSha256: string; coverage: ResultTimingCoverage | null } {
  const sqlSha256 = hash(item.sql);
  const found = resultTimingCoverage.get(sqlSha256);
  const coverage = found && found.kind === item.kind && found.name === item.name && item.readOnly
    ? found : null;
  return { sqlSha256, coverage };
}

function resultStatementTiming(item: SqlTrace) {
  const shape = z.object({ observedAt: z.string() }).safeParse(item.result);
  if (!shape.success) return { observedAt: null, gapMs: null, invalid: false };
  const observedAt = shape.data.observedAt;
  const timestamp = z.string().datetime({ offset: true }).safeParse(observedAt);
  const fraction = /\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/u.exec(observedAt)?.[1] ?? '';
  const jsStart = Date.parse(item.startedAt), sqlStart = Date.parse(observedAt);
  if (!timestamp.success || fraction.length > 6 || !Number.isFinite(jsStart) || !Number.isFinite(sqlStart))
    return { observedAt, gapMs: null, invalid: true };
  // Date.parse retains milliseconds; preserve PostgreSQL's remaining microseconds.
  const gapMs = sqlStart - jsStart + Number(fraction.padEnd(6, '0').slice(3, 6)) / 1000;
  if (gapMs < 0) return { observedAt, gapMs: null, invalid: true };
  return { observedAt, gapMs, invalid: false };
}

function completionElapsed(item: SqlTrace): number | null {
  const start = Date.parse(item.startedAt), end = Date.parse(item.completedAt);
  const elapsed = end - start;
  return Number.isFinite(start) && Number.isFinite(end) && elapsed >= 0 ? elapsed : null;
}

/** Uses only an unchanged SQL result's own statement timestamp; no Docker log reads run here. */
export function createQueryLatencyMonitor(target: { container: string; database: string }, recordLogRead?: LogReadObserver):
  { afterQuery(item: SqlTrace): void; assertNoLatencyFailure(): void };
export function createQueryLatencyMonitor() {
  const { map: resultTimingCoverage } = loadSqlCoverage(selectedBaselineBinding());
  // Keep existing transport call sites intact. Native collection happens only after the run.
  let failure: Error | null = null;
  function assertNoLatencyFailure(): void { if (failure) throw failure; }
  function fail(item: SqlTrace, code: QueryLatencyDiagnostic['code'], sqlStartedAt: string | null,
    gap: number | null, details: string[]): never {
    item.latencyDiagnostic = { code, queryId: item.queryId, jsStartedAt: item.startedAt, sqlStartedAt,
      jsStartToSqlStartMs: gap, limitMs: 1000, source: 'SQL result observedAt', details };
    failure = new QueryLatencyError(item.latencyDiagnostic);
    throw failure;
  }
  function afterQuery(item: SqlTrace): void {
    assertNoLatencyFailure();
    const jsCompletionElapsedMs = completionElapsed(item);
    item.completionTimingGate = { status: jsCompletionElapsedMs !== null && jsCompletionElapsedMs <= 1500 ? 'GATED' : 'FAIL',
      jsCompletionElapsedMs, limitMs: 1500, source: 'JavaScript completedAt minus startedAt' };
    if (item.completionTimingGate.status === 'FAIL') {
      failure = new Error((jsCompletionElapsedMs === null ? 'QUERY_COMPLETION_TIMING_INVALID:' : 'QUERY_COMPLETION_LATENCY_LIMIT_EXCEEDED:')
        + item.queryId + ':' + jsCompletionElapsedMs);
      throw failure;
    }
    const { sqlSha256, coverage } = coverageFor(item, resultTimingCoverage);
    if (!coverage) fail(item, 'SQL_START_TIMING_MISSING', null, null,
      ['SQL_NOT_IN_EXACT_RESULT_TIMING_COVERAGE:' + sqlSha256]);
    if (!coverage.requiredObservedAt) {
      item.resultTimingGate = { status: 'EXEMPT', sqlSha256, source: 'explicit exact-SQL exemption',
        observedAt: null, jsStartToSqlStartMs: null, limitMs: 1000, exemptionReason: coverage.exemptionReason };
      return;
    }
    const timing = resultStatementTiming(item);
    if (timing.invalid) fail(item, 'SQL_START_TIMING_INVALID', timing.observedAt, null,
      ['REQUIRED_STATEMENT_TIMESTAMP_INVALID']);
    if (timing.observedAt === null || timing.gapMs === null)
      fail(item, 'SQL_START_TIMING_MISSING', null, null, ['REQUIRED_STATEMENT_TIMESTAMP_MISSING']);
    item.resultTimingGate = { status: 'GATED', sqlSha256, source: 'SQL result observedAt',
      observedAt: timing.observedAt, jsStartToSqlStartMs: timing.gapMs, limitMs: 1000, exemptionReason: null };
    if (timing.gapMs > 1000)
      fail(item, 'SQL_START_LATENCY_LIMIT_EXCEEDED', timing.observedAt, timing.gapMs, []);
  }
  return { afterQuery, assertNoLatencyFailure };
}

/** Collects native logs once after the run. Native acquisition/parsing is reporting only. */
export function collectNativePostgresArchive(target: { container: string; database: string },
  rawLogOutput: string, recordLogRead?: LogReadObserver) {
  const warnings: string[] = [];
  const startedAtUtc = new Date().toISOString();
  const command = ['/usr/bin/docker', '--host', 'unix:///var/run/docker.sock', 'logs', target.container];
  let stdout = '', stderr = '';
  let exitCode: number | null = null, signal: string | null = null, error: string | null = null;
  try {
    const logRead = spawnSync(command[0], command.slice(1), { encoding: 'utf8', maxBuffer: 128_000_000 });
    stdout = logRead.stdout ?? ''; stderr = logRead.stderr ?? '';
    exitCode = logRead.status; signal = logRead.signal; error = logRead.error?.message ?? null;
    if (exitCode !== 0 || error) warnings.push('POSTGRES_LOG_READ_UNAVAILABLE:' + (error ?? exitCode));
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
    warnings.push('POSTGRES_LOG_READ_UNAVAILABLE:' + error);
  }
  if (recordLogRead) {
    try { recordLogRead({ command, startedAtUtc, completedAtUtc: new Date().toISOString(),
      exitCode, signal, error, stdout, stderr }); }
    catch (caught) { warnings.push('POSTGRES_LOG_RECEIPT_UNAVAILABLE:'
      + (caught instanceof Error ? caught.message : String(caught))); }
  }
  const rawLog = stdout + stderr;
  try { writeFileSync(rawLogOutput, rawLog, { flag: 'wx' }); }
  catch (caught) { warnings.push('POSTGRES_RAW_LOG_ARCHIVE_UNAVAILABLE:'
    + (caught instanceof Error ? caught.message : String(caught))); }
  let records: LogRecord[] = [], native = new Map<string, NativeStatement[]>();
  try { ({ records, native } = parseNativeLog(rawLog, warnings)); }
  catch (caught) { warnings.push('POSTGRES_NATIVE_REPORT_UNAVAILABLE:'
    + (caught instanceof Error ? caught.message : String(caught))); }
  return { records, native, warnings, rawLogBytes: Buffer.byteLength(rawLog),
    rawLogRead: { exitCode, signal, error } };
}
function readerPath(label: string): string {
  const parts = label.split(':');
  return /^[a-f0-9]{64}$/u.test(parts[0]) ? parts[1] : parts[0];
}

/** Shared live query/archive finalization; A keeps its separate exact 236-comparison wrapper. */
export function finalizeQueryArchive(trace: SqlTrace[], operations: OperationTiming[],
  target: { container: string; database: string }, rawLogOutput: string, recordLogRead?: LogReadObserver) {
  const { map: resultTimingCoverage, totals: coverageTotals } = loadSqlCoverage(selectedBaselineBinding());
  const validationErrors: string[] = [];
  const nativeArchive = collectNativePostgresArchive(target, rawLogOutput, recordLogRead);
  const nativeReportingWarnings = [...nativeArchive.warnings];
  const { records, native } = nativeArchive;
  // A transport may record its one exact catalogue query before the first operation.
  // Empty operation spans remain valid; no query count per operation is imposed.
  const firstTraceStart = operations[0]?.traceStart ?? 0;
  if (firstTraceStart !== 0 && firstTraceStart !== 1) {
    validationErrors.push('EXACT_CATALOGUE_TRACE_PREFIX_REQUIRED');
  } else if (firstTraceStart === 1) {
    const prefix = trace[0];
    const classified = prefix ? coverageFor(prefix, resultTimingCoverage).coverage : null;
    if (!classified || classified.kind !== 'read-sql'
      || classified.name !== 'person_catalog_preflight' || classified.requiredObservedAt)
      validationErrors.push('EXACT_CATALOGUE_TRACE_PREFIX_REQUIRED');
  }
  let nextTraceIndex = firstTraceStart;
  for (const operation of operations) {
    const { traceStart, traceEnd } = operation;
    if (traceEnd === null || !Number.isSafeInteger(traceStart) || !Number.isSafeInteger(traceEnd)
      || traceStart < 0 || traceEnd < traceStart || traceEnd > trace.length) {
      validationErrors.push('OPERATION_TRACE_RANGE_INVALID:' + operation.label);
      continue;
    }
    if (traceStart !== nextTraceIndex)
      validationErrors.push('OPERATION_TRACE_RANGES_NOT_CONTIGUOUS:' + operation.label);
    nextTraceIndex = traceEnd;
  }
  if (operations.length && nextTraceIndex !== trace.length)
    validationErrors.push('OPERATION_TRACE_DOES_NOT_END_AT_TRACE_LENGTH');
  function enrich(item: SqlTrace, operation: OperationTiming | null) {
    const statements = native.get(item.queryId) ?? [];
    const main = statements.filter(statement => statement.statement === item.sql || statement.statement === item.sql + ';');
    const selected = main.length === 1 ? main[0] : null;
    if (!selected || selected.sqlDurationMs === null || selected.sqlCompletedAt === null)
      nativeReportingWarnings.push('EXACT_NATIVE_SQL_DURATION_UNAVAILABLE:' + item.queryId);
    const nativeJsStartToSqlStartMs = selected ? Date.parse(selected.sqlStartedAt) - Date.parse(item.startedAt) : null;
    const classification = coverageFor(item, resultTimingCoverage), recorded = item.resultTimingGate;
    if (!classification.coverage || !recorded || recorded.sqlSha256 !== classification.sqlSha256) {
      validationErrors.push('EXPLICIT_RESULT_TIMING_CLASSIFICATION_REQUIRED:' + item.queryId);
    } else if (classification.coverage.requiredObservedAt) {
      const timing = resultStatementTiming(item);
      if (recorded.status !== 'GATED' || timing.invalid || timing.gapMs === null
        || recorded.jsStartToSqlStartMs !== timing.gapMs || recorded.observedAt !== timing.observedAt)
        validationErrors.push('RESULT_STATEMENT_TIMING_MISSING_OR_CHANGED:' + item.queryId);
      if (timing.gapMs !== null && timing.gapMs > 1000)
        validationErrors.push('SQL_START_LATENCY_LIMIT_EXCEEDED:' + item.queryId);
    } else if (recorded.status !== 'EXEMPT' || recorded.jsStartToSqlStartMs !== null
      || recorded.observedAt !== null || recorded.exemptionReason !== classification.coverage.exemptionReason
      || typeof recorded.exemptionReason !== 'string' || !recorded.exemptionReason.trim()) {
      validationErrors.push('EXACT_SQL_EXEMPTION_INVALID:' + item.queryId);
    }
    const elapsed = completionElapsed(item), completion = item.completionTimingGate;
    if (!completion || completion.status !== 'GATED' || elapsed === null
      || completion.jsCompletionElapsedMs !== elapsed || completion.limitMs !== 1500
      || completion.source !== 'JavaScript completedAt minus startedAt')
      validationErrors.push('QUERY_COMPLETION_TIMING_MISSING_OR_CHANGED:' + item.queryId);
    if (elapsed !== null && elapsed > 1500)
      validationErrors.push('QUERY_COMPLETION_LATENCY_LIMIT_EXCEEDED:' + item.queryId);
    const jsStartToSqlStartMs = recorded?.jsStartToSqlStartMs ?? null;
    const observed = z.object({ observedAt: z.string() }).safeParse(item.result);
    const observedAt = observed.success ? observed.data.observedAt : null;
    if (observedAt && !Number.isFinite(Date.parse(observedAt))) validationErrors.push('SQL_OBSERVED_AT_INVALID:' + item.queryId);
    return { ...item, operationLabel: operation?.label ?? null, readerPath: operation?.readerPath ?? 'transport_preflight',
      sqlDurationMs: selected?.sqlDurationMs ?? null, sqlDurationSource: 'PostgreSQL native log duration',
      sqlStartedAt: selected?.sqlStartedAt ?? null, sqlCompletedAt: selected?.sqlCompletedAt ?? null,
      transportElapsedMs: completionElapsed(item),
      jsCompletionElapsedMs: elapsed, completionGateStatus: completion?.status ?? null,
      jsStartToSqlStartMs, gapSource: recorded?.source ?? null, timingGateStatus: recorded?.status ?? null,
      timingExemptionReason: recorded?.exemptionReason ?? null,
      nativeJsStartToSqlStartMs, nativeGapOverOneSecond: nativeJsStartToSqlStartMs !== null && nativeJsStartToSqlStartMs > 1000,
      gapOverOneSecond: jsStartToSqlStartMs !== null && jsStartToSqlStartMs > 1000,
      requestToSqlStartMs: jsStartToSqlStartMs,
      observedAt, requestToObservedAtMs: observedAt ? Date.parse(observedAt) - Date.parse(item.startedAt) : null,
      operationStartToObservedAtMs: observedAt && operation ? Date.parse(observedAt) - operation.jsStartedMillis : null,
      operationCompletionSnapshotAgeMs: observedAt && operation?.jsCompletedMillis !== null && operation
        ? operation.jsCompletedMillis - Date.parse(observedAt) : null,
      diagnosticLogLines: records.filter(record => record.queryId === item.queryId
        && /^\s*LOG:\s+/u.test(record.message) && !/^\s*LOG:\s+(?:statement:|duration:)/u.test(record.message)).length,
      nativeStatements: statements, transactionStatements: statements.filter(statement => statement !== selected) };
  }
  const queries = trace.map((item, index) => enrich(item, operations.find(operation => index >= operation.traceStart
    && operation.traceEnd !== null && index < operation.traceEnd) ?? null));
  const gatedSqlHashes = new Set(queries.filter(query => query.timingGateStatus === 'GATED')
    .map(query => query.resultTimingGate?.sqlSha256).filter((value): value is string => value !== undefined));
  const missingRequiredHeadHashes = [...resultTimingCoverage.entries()]
    .filter(([sqlSha256, coverage]) => coverage.requiredObservedAt && !gatedSqlHashes.has(sqlSha256))
    .map(([sqlSha256]) => sqlSha256);
  const gated = queries.filter(query => query.timingGateStatus === 'GATED').length;
  const exempt = queries.filter(query => query.timingGateStatus === 'EXEMPT').length;
  const completionGated = queries.filter(query => query.completionGateStatus === 'GATED').length;
  if (gated + exempt !== queries.length) validationErrors.push('GATED_PLUS_EXEMPT_MUST_EQUAL_TOTAL_CALLS');
  if (completionGated !== queries.length) validationErrors.push('EVERY_CALL_COMPLETION_GATE_REQUIRED');
  const resultTimingGateCoverage = { totalCalls: queries.length, requiredDistinctSql: coverageTotals.required, explicitlyExemptDistinctSql: coverageTotals.exempt,
    gatedQueryCount: gated, exemptQueryCount: exempt, unclassifiedQueryCount: queries.length - gated - exempt,
    gatedDistinctSqlCount: gatedSqlHashes.size, gatedDistinctSqlSha256s: [...gatedSqlHashes], missingRequiredHeadSqlSha256s: missingRequiredHeadHashes };
  const completionTimingGateCoverage = { totalCalls: queries.length, gatedQueryCount: completionGated,
    exemptQueryCount: 0, limitMs: 1500 };
  return { queries, nativeArchive, nativeReportingWarnings, validationErrors, gatedSqlHashes,
    missingRequiredHeadHashes, resultTimingGateCoverage, completionTimingGateCoverage };
}

/** Measures capture operations separately from their unchanged compared serialization. */
export function createCaptureTelemetry(config: TelemetryConfig) {
  const binding = selectedBaselineBinding();
  if (config.frozenFreezeReceipt !== binding.frozen.freezeReceipt.path
    || config.frozenDumpSha256 !== binding.frozen.dump.sha256
    || config.deadlineGate.deadlineUtc !== binding.freshness.deadlineUtc
    || config.deadlineGate.minimumReserveSeconds !== binding.freshness.minimumSequenceSeconds[config.mode]) {
    throw new Error('TELEMETRY_BASELINE_BINDING_MISMATCH');
  }
  const operations: OperationTiming[] = [];
  const hostStartedAtUtc = new Date().toISOString();
  const applicationMonotonicStart = performance.now();
  function begin(label: string, jsStartedMillis: number, traceStart: number): OperationToken {
    const operation: OperationTiming = { label, readerPath: readerPath(label), jsStartedMillis,
      jsStartedAt: new Date(jsStartedMillis).toISOString(), jsCompletedMillis: null, jsCompletedAt: null,
      elapsedMs: null, exceededOneSecond: null, traceStart, traceEnd: null, status: 'RUNNING', error: null };
    operations.push(operation);
    return { operation, monotonicStart: performance.now() };
  }
  function complete(token: OperationToken, traceEnd: number, error?: unknown): void {
    const jsCompletedMillis = Date.now();
    const elapsedMs = performance.now() - token.monotonicStart;
    Object.assign(token.operation, { jsCompletedMillis, jsCompletedAt: new Date(jsCompletedMillis).toISOString(),
      elapsedMs, exceededOneSecond: elapsedMs > 1000, traceEnd, status: error === undefined ? 'PASS' : 'FAIL',
      error: error === undefined ? null : error instanceof Error ? error.message : String(error) });
  }
  function finalize(transport: TelemetryTransport) {
    const applicationElapsedMs = performance.now() - applicationMonotonicStart;
    const { queries, nativeArchive, nativeReportingWarnings, validationErrors, gatedSqlHashes,
      missingRequiredHeadHashes, resultTimingGateCoverage, completionTimingGateCoverage } =
      finalizeQueryArchive(transport.trace, operations, config.target, config.rawLogOutput);
    type EnrichedQuery = typeof queries[number];
    function slowest(items: EnrichedQuery[]) {
      return items.reduce<EnrichedQuery | null>((prior, item) => item.sqlDurationMs !== null
        && (prior?.sqlDurationMs === null || prior?.sqlDurationMs === undefined || item.sqlDurationMs > prior.sqlDurationMs)
        ? item : prior, null);
    }
    let comparatorPassed = false;
    let captureSha256: string | null = null, comparisonSha256: string | null = null;
    try {
      const captureBytes = readFileSync(config.captureOutput), comparisonBytes = readFileSync(config.comparisonOutput);
      captureSha256 = hash(captureBytes); comparisonSha256 = hash(comparisonBytes);
      const comparison = z.object({ status: z.literal('PASS'), mode: z.literal(config.mode), outputs: z.literal(236),
        allReadOnly: z.literal(true), fieldsStripped: z.literal(false), arrayOrderNormalized: z.literal(false) })
        .safeParse(JSON.parse(comparisonBytes.toString('utf8')) as unknown);
      comparatorPassed = comparison.success;
    } catch (error) { validationErrors.push('COMPARATOR_REPORT_UNAVAILABLE:' + (error instanceof Error ? error.message : String(error))); }
    if (comparatorPassed && (operations.length !== 236 || operations.some((operation, index) =>
      operation.label !== config.expectedLabels[index] || operation.status !== 'PASS'))) validationErrors.push('EXACT_236_OPERATION_TIMINGS_REQUIRED');
    if (comparatorPassed && transport.trace.length === 0)
      validationErrors.push('NONEMPTY_QUERY_TRACE_REQUIRED');
    if (comparatorPassed && gatedSqlHashes.size === 0)
      validationErrors.push('NONEMPTY_GATED_SNAPSHOT_COVERAGE_REQUIRED');
    // The immutable HEAD reader loop covers all nineteen cohort snapshot texts.
    // Candidate registry composition and its attestation consumer remain separately blocked.
    if (comparatorPassed && config.mode === 'head' && missingRequiredHeadHashes.length)
      validationErrors.push('HEAD_REQUIRED_SQL_GATE_COVERAGE_MISSING:' + missingRequiredHeadHashes.join(','));
    let frozenReceipt: unknown = null;
    try {
      frozenReceipt = z.object({ capturedAt: z.literal(binding.frozen.freezeReceipt.capturedAtUtc), dumpSha256: z.literal(binding.frozen.dump.sha256) }).passthrough()
        .parse(JSON.parse(readFileSync(config.frozenFreezeReceipt, 'utf8')) as unknown);
    } catch (error) { validationErrors.push('FROZEN_DATE_PROVENANCE_INVALID:' + (error instanceof Error ? error.message : String(error))); }
    const report = { status: comparatorPassed && validationErrors.length === 0 ? 'MEASURED' : 'FAILED', mode: config.mode,
      target: config.target, containerId: transport.receipt.containerId, comparatorPassed, captureSha256, comparisonSha256,
      javaScriptClock: 'native Date.now; monotonic performance.now for elapsed; no clock replacement',
      operationElapsedScope: 'operation callback through unchanged serialization and comparison; excludes persistence and final log collection',
      applicationElapsedMs,
      applicationElapsedScope: 'capture and comparison, including output persistence; excludes transport construction and final log collection',
      nativeDurationScope: 'exact unchanged main SQL; transaction-control statements listed separately',
      loggingOverhead: 'log_statement=all and log_min_duration_statement=0 remain enabled; zero Docker log reads occur before or after queries; one full native archive collection occurs only after the run and is reporting only, with no retry or timing adjustment',
      latencyStopRule: 'the 19 exact snapshot SQL hashes require observedAt; missing/invalid observedAt, unknown SQL or a required statement gap above 1000 ms aborts and blocks later queries; 173 exact SQL hashes are explicitly snapshot-exempt with null timing and recorded reasons; every SQL call additionally requires valid JS completion minus start no greater than 1500 ms; native reporting never affects acceptance',
      timestampPrecision: 'observedAt preserves PostgreSQL microseconds against millisecond JavaScript starts; native log timestamps have millisecond precision and durations are reporting only',
      offsetInterpretation: 'request-to-SQL and observedAt offsets include transport and scheduling; they are not pure clock skew',
      sourceDatesChanged: false, fieldsStripped: false, arrayOrderNormalized: false,
      dateProvenance: { frozenReceipt, dumpHeaderTimestamp: binding.frozen.dumpHeaderTimestamp,
        dumpHeaderTimezone: 'absent; UTC interpretation corroborated by frozen receipt capturedAt',
        restoration: transport.receipt.restoration, receiptTimestamps: transport.receipt.timestamps,
        capturePreflight: transport.dateProvenance, hostStartedAtUtc, hostCompletedAtUtc: new Date().toISOString() },
      catalogPreflight: transport.catalogPreflight,
      deadlineGate: config.deadlineGate,
      expectedOperationCount: 236, attemptedOperationCount: operations.length,
      unattemptedLabels: config.expectedLabels.slice(operations.length), operations,
      operationsOverOneSecond: operations.filter(operation => operation.exceededOneSecond), queries,
      queriesOverOneSecondStartGap: queries.filter(query => query.gapOverOneSecond),
      resultTimingGateCoverage: { ...resultTimingGateCoverage,
        missingRequiredHeadSqlSha256s: config.mode === 'head' ? missingRequiredHeadHashes : null },
      completionTimingGateCoverage,
      slowestQueryByReaderPath: [...new Set(queries.map(query => query.readerPath))]
        .map(path => ({ readerPath: path, slowestQuery: slowest(queries.filter(query => query.readerPath === path)) })),
      totalApplicationElapsedByReaderPath: [...new Set(operations.map(operation => operation.readerPath))]
        .map(path => ({ readerPath: path, elapsedMs: operations.filter(operation => operation.readerPath === path)
          .reduce((total, operation) => total + (operation.elapsedMs ?? 0), 0) })),
      totalDiagnosticLogLines: queries.reduce((total, query) => total + query.diagnosticLogLines, 0),
      rawPostgresLogOutput: config.rawLogOutput, rawLogRead: nativeArchive.rawLogRead,
      nativeReportingStatus: nativeReportingWarnings.length ? 'REPORT_WITH_WARNINGS' : 'REPORTED',
      nativeReportingWarnings, validationErrors };
    writeFileSync(config.output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    if (report.status === 'MEASURED') {
      writeFileSync(config.attestationOutput, JSON.stringify({
        version: config.mode === 'head' ? 'task1-head-capture-attestation-v2' : 'task1-candidate-capture-attestation-v2',
        status: 'PASS', mode: config.mode, outputs: 236, containerId: transport.receipt.containerId,
        creationReceiptSha256: transport.receiptFileSha256, nativeTelemetryStatus: 'REPORT_ONLY',
        resultTimingGateStatus: 'PASS', resultTimingGateCoverage: report.resultTimingGateCoverage,
        completionTimingGateStatus: 'PASS', completionTimingGateCoverage: report.completionTimingGateCoverage,
        captureSha256, comparisonSha256, telemetrySha256: hash(readFileSync(config.output)),
        completedAtUtc: new Date().toISOString() }, null, 2) + '\n', { flag: 'wx' });
    }
    return report;
  }
  return { operations, begin, complete, finalize };
}
export type CaptureTelemetry = ReturnType<typeof createCaptureTelemetry>;
