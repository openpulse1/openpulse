import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { z } from 'zod';
import { loadBaselineBinding } from './task1-baseline-binding.mjs';
import { loadSqlCoverage } from './task1-sql-coverage.mjs';
import type { BaselineBinding } from './task1-baseline-binding.mjs';

const proposedTask1Overlays = [
  'lib/entities/connection-repository.ts',
  'lib/entities/connections.ts',
  'lib/entities/connectors/people.ts',
  'lib/entities/corpus-discovery.ts',
  'lib/entities/discovery.ts',
  'lib/entities/evidence.ts',
  'lib/entities/identity-source.ts',
  'lib/entities/person-identity.ts',
  'lib/entities/person-publication.ts',
  'lib/entities/person-readiness.ts',
  'lib/entities/person-research.ts',
  'lib/entities/published-corpus-connections.ts',
  'lib/entities/query-read-snapshot.ts',
  'lib/entities/repository.ts',
  'lib/entities/request-connection-repository.ts',
  'lib/entities/runtime.ts',
] as const;
const modeSchema = z.enum(['candidate', 'head']);
export type Task1CohortMode = z.infer<typeof modeSchema>;
const purposeSchema = z.literal('capture-review');
const frozenSchema = z.object({ status: z.literal('CAPTURED'),
  outputs: z.array(z.object({ label: z.string(), serialization: z.string(), sha256: z.string() })).length(236) });
type CommandResult = { command: string; args: string[]; cwd: string; exitCode: number; stdoutSha256: string };
type SourceHash = { path: string; sha256: string };
type SourceDifference = {
  path: string;
  state: 'added' | 'deleted' | 'modified';
  headSha256: string | null;
  rawSha256: string | null;
  classification: 'proposed-task1-overlay' | 'task1-transitive-dependency' | 'unrelated-workspace-extra';
};
function hash(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function replaceOnce(source: string, before: string, after: string): string {
  if (source.split(before).length !== 2) throw new Error('CAPTURE_PLUMBING_PATCH_NOT_UNIQUE:' + before.slice(0, 80));
  return source.replace(before, after);
}
function collectSources(directory: string): string[] {
  return readdirSync(directory).sort().flatMap(name => {
    const filename = join(directory, name);
    if (statSync(filename).isDirectory()) return collectSources(filename);
    return /\.(?:ts|tsx|js|mjs|json)$/u.test(name) ? [filename] : [];
  });
}
function writeNew(filename: string, bytes: string | Buffer): void {
  mkdirSync(dirname(filename), { recursive: true });
  writeFileSync(filename, bytes, { flag: 'wx' });
}
function writeShared(filename: string, value: unknown): void {
  const bytes = JSON.stringify(value, null, 2) + '\n';
  if (existsSync(filename)) {
    if (readFileSync(filename, 'utf8') !== bytes) throw new Error('SHARED_SOURCE_REVIEW_CHANGED:' + filename);
    return;
  }
  writeNew(filename, bytes);
}
function comparatorBlock(capture: string): string {
  const start = capture.indexOf('      const expected = frozenOutputs[results.length - 1];');
  const condition = capture.indexOf("throw new Error('FROZEN_READER_SERIALIZATION_MISMATCH:' + label);", start);
  const end = capture.indexOf('\n', condition) + 1;
  if (start < 0 || condition < 0 || end === 0) throw new Error('CAPTURE_COMPARATOR_BLOCK_NOT_FOUND');
  return capture.slice(start, end);
}
function launcherChecks(launcher: string): string {
  const start = launcher.indexOf("  if (result.outputs.length !== 236");
  const end = launcher.indexOf("  const summary=", start);
  if (start < 0 || end < 0) throw new Error('LAUNCHER_CHECK_BLOCK_NOT_FOUND');
  return launcher.slice(start, end);
}
function launcherComparison(launcher: string): string {
  const start = launcher.indexOf("  if (result.outputs.length !== 236");
  if (start < 0) throw new Error('LAUNCHER_COMPARISON_BLOCK_NOT_FOUND');
  return launcher.slice(start);
}
type Region = { id: string; filename: string; label?: string; startLine: number; endLine: number;
  startByte: number; endByte: number; bytes: number; sha256: string };
function literalRegions(capture: string, launcher: string): Region[] {
  const regions: Region[] = [];
  function add(id: string, filename: string, source: string, start: number, end: number, label?: string): void {
    if (start < 0 || end <= start) throw new Error('LITERAL_REGION_NOT_FOUND:' + id);
    const bytes = Buffer.from(source.slice(start, end));
    regions.push({ id, filename, ...(label === undefined ? {} : { label }),
      startLine: source.slice(0, start).split('\n').length, endLine: source.slice(0, end).split('\n').length,
      startByte: Buffer.byteLength(source.slice(0, start)), endByte: Buffer.byteLength(source.slice(0, end)),
      bytes: bytes.length, sha256: hash(bytes) });
  }
  const parsed = ts.createSourceFile('capture-cohort-readers.ts', capture, ts.ScriptTarget.Latest, true);
  let callbackCount = 0;
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'capture') {
      const callback = node.arguments[1];
      if (!callback || !ts.isArrowFunction(callback)) throw new Error('UNEXPECTED_CAPTURE_CALLBACK_SHAPE');
      add('reader_callback_' + String(++callbackCount).padStart(2, '0'), 'capture-cohort-readers.ts', capture,
        callback.getStart(parsed), callback.end, node.arguments[0].getText(parsed));
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  if (callbackCount !== 14) throw new Error('EXPECTED_14_LITERAL_READER_CALLBACKS');
  const expectedStart = capture.indexOf('      const expected = frozenOutputs[results.length - 1];');
  const expectedEnd = capture.indexOf('\n', expectedStart) + 1;
  add('comparison_expected_statement', 'capture-cohort-readers.ts', capture, expectedStart, expectedEnd);
  const comparisonStart = capture.indexOf('      if (!expected || expected.label !== label || expected.serialization !== serialization)', expectedEnd);
  add('comparison_exact_string_statement', 'capture-cohort-readers.ts', capture, comparisonStart, capture.indexOf('\n', comparisonStart) + 1);
  const captureTailStart = capture.indexOf("    requireGate(cohort.some(identity => identity.entityId === '902e9db8-094e-44af-8ede-99096b0add53')");
  add('capture_final_tail_checks', 'capture-cohort-readers.ts', capture, captureTailStart, capture.length);
  const launcherStart = launcher.indexOf('  if (result.outputs.length !== 236');
  const launcherSummary = launcher.indexOf('  const summary=', launcherStart);
  add('launcher_exact_reader_checks', 'run-cohort-capture.mts', launcher, launcherStart, launcherSummary);
  const telemetryStart = launcher.indexOf('const telemetryReport = telemetry.finalize(transport);', launcherSummary);
  add('launcher_original_comparison_tail', 'run-cohort-capture.mts', launcher, launcherStart,
    telemetryStart < 0 ? launcher.length : telemetryStart);
  return regions;
}

export type Task1CohortTemplates = { capture: string; transport: string; launcher: string };

/** Renders the historical templates in memory without invoking commands or writing artifacts. */
export function generateTask1CohortArtifacts(inputMode: Task1CohortMode, binding: BaselineBinding, templates: Task1CohortTemplates) {
  const mode = modeSchema.parse(inputMode);
  const reviewRoot = binding.runs.reviewRoot;
  const target = binding.runs.targets[mode];
  const frozenDumpHash = binding.frozen.dump.sha256;
  const frozenOutputsHash = binding.frozen.outputs.sha256;
  const approvedMigration = binding.migration.sha256;
  const captureBytes = Buffer.from(templates.capture);
  const transportBytes = Buffer.from(templates.transport);
  const launcherBytes = Buffer.from(templates.launcher);
  // Immutable historical template literals, used only as exact-once replacement anchors.
  const comparatorFrozenRoot = '/home/lunga/openpulse-evidence/phase37-task1-regenerated-baseline-20261018';
  const comparatorFrozenOutputsHash = 'b2fac4944ff0588072e052c6340612100be83b6e7d012050f1294971cfa3180a';
  const output = join(reviewRoot, mode + '-cohort-reader-outputs.json');
  const comparison = join(reviewRoot, mode + '-cohort-comparison.json');
  const telemetryOutput = join(reviewRoot, mode + '-capture-telemetry.json');
  const rawLogOutput = join(reviewRoot, mode + '-postgres-native.log');
  const attestationOutput = join(reviewRoot, mode + '-capture-attestation.json');
  const receiptFile = join(reviewRoot, mode === 'candidate' ? 'candidate-apply-receipt.json' : 'head-clone-creation.json');
  const executionGate = "if (process.env.PERSON_TASK1_CLOCK_DIFF_APPROVAL !== 'approved-fresh-clones') throw new Error('CLOCK_DIFF_APPROVAL_REQUIRED');";
  const oldOutput = '/home/lunga/openpulse-evidence/phase37-task1-clones-20261019/head-cohort-reader-outputs.json';
  const oldComparison = '/home/lunga/openpulse-evidence/phase37-task1-clones-20261019/head-cohort-comparison.json';
  let capture = captureBytes.toString('utf8');
  capture = replaceOnce(capture, '    const nativeClock = Date.now;\n    const now = nativeClock();\n    Date.now = () => now;', '    const now = Date.now();');
  capture = replaceOnce(capture, '    } finally { Date.now = nativeClock; }', '    }');
  capture = replaceOnce(capture,
    'Each sequential operation freezes Date.now to its actual start time; SQL statement/transaction clocks stay real and are retained in the trace. This does not prove cross-run byte equivalence.',
    'Each sequential operation records its actual start time separately; native Date.now continues advancing. SQL clocks, reader tolerances, source dates, fields and array order remain unchanged.');
  capture = replaceOnce(capture, JSON.stringify(oldOutput), JSON.stringify(output));

  let transport = transportBytes.toString('utf8');
  transport = replaceOnce(transport, "import { execFileSync } from 'node:child_process';",
    "import { execFileSync } from 'node:child_process';\nimport { createHash } from 'node:crypto';\nimport { readFileSync } from 'node:fs';\nimport { z } from 'zod';");
  transport = replaceOnce(transport, '  startedAt: string;', '  queryId: string;\n  startedAt: string;');
  transport = replaceOnce(transport,
    "    const item: SqlTrace = { ...info, sql, readOnly, startedAt: new Date().toISOString(), completedAt: '' };",
    "    const queryId = 'task1-query-' + String(trace.length + 1).padStart(6, '0');\n"
      + "    const item: SqlTrace = { ...info, sql, readOnly, queryId, startedAt: new Date().toISOString(), completedAt: '' };");
  transport = replaceOnce(transport, "[...docker, 'exec', '-i', config.container, 'psql', '-X', '-qAt',",
    "[...docker, 'exec', '-i', '-e', 'PGAPPNAME=' + queryId,\n"
      + "        '-e', 'PGOPTIONS=-c log_statement=all -c log_min_duration_statement=0', config.container, 'psql', '-X', '-qAt',");
  transport = replaceOnce(transport, '  container: "openpulse-entity-task1-headcontrol-20261019";\n  database: "task1_headcontrol_20261019";',
    '  container: ' + JSON.stringify(target.container) + ';\n  database: ' + JSON.stringify(target.database) + ';');
  transport = replaceOnce(transport,
    "  if (process.env.PERSON_TASK1_COHORT_GATE !== 'clone1-applied-catalog-pass') throw new Error('ROOT_GATE1_PASS_REQUIRED');",
    '  ' + executionGate + '\n'
    + "  const receiptFile = " + JSON.stringify(receiptFile) + ";\n"
    + "  const receiptBytes = readFileSync(receiptFile);\n"
    + "  const utc = z.string().datetime({ offset: true });\n"
    + "  const receipt = z.object({ version: z.literal(" + JSON.stringify(mode === 'candidate' ? 'task1-local-clone-application-v1' : 'task1-local-clone-creation-v1') + "),\n"
    + "    status: z.literal('PASS'), mode: z.literal(" + JSON.stringify(mode) + "),\n"
    + "    container: z.literal(" + JSON.stringify(target.container) + "), database: z.literal(" + JSON.stringify(target.database) + "),\n"
    + "    containerId: z.string().regex(/^[a-f0-9]{64}$/u), dumpSha256: z.literal(" + JSON.stringify(frozenDumpHash) + "),\n"
    + "    migrationApplied: z.literal(" + String(mode === 'candidate') + "),\n"
    + (mode === 'candidate' ? "    migrationSha256: z.literal(" + JSON.stringify(approvedMigration) + "),\n"
      + "    application: z.object({status:z.literal('APPLIED'),atomic:z.literal(true),stdinSha256:z.literal(" + JSON.stringify(approvedMigration) + "),completedAtUtc:utc}),\n" : '')
    + "    restoration: z.object({status:z.literal('PASS'),fresh:z.literal(true),recordsMatch:z.literal(true),restoredAtUtc:utc,dumpSha256:z.literal(" + JSON.stringify(frozenDumpHash) + ")}),\n"
    + "    catalog: z.object({personSurfaceTable:z.literal(" + (mode === 'candidate' ? "'public.entity_person_name_surfaces'" : 'null') + "),\n"
    + "      personPublisher:z.literal(" + (mode === 'candidate' ? "'public.publish_person_identities(jsonb)'" : 'null') + "),\n"
    + "      surfacesPresent:z.literal(" + String(mode === 'candidate') + "),publisherPresent:z.literal(" + String(mode === 'candidate') + ")}),\n"
    + "    isolation: z.object({network:z.literal('none'),noPorts:z.literal(true),noBinds:z.literal(true),noMounts:z.literal(true),tmpfs:z.literal('/var/lib/postgresql/data'),phase37Task1Label:z.literal(true)}),\n"
    + "    timestamps: z.object({createdAtUtc:utc,checkedAtUtc:utc,containerUtc:utc,sqlUtc:utc})\n"
    + "  }).parse(JSON.parse(receiptBytes.toString('utf8')) as unknown);\n"
    + "  const receiptFileSha256 = createHash('sha256').update(receiptBytes).digest('hex');\n"
    + (mode === 'candidate' ? "  if (createHash('sha256').update(readFileSync(" + JSON.stringify(binding.migration.path) + ")).digest('hex') !== "
      + JSON.stringify(approvedMigration) + ") throw new Error('APPLIED_MIGRATION_SOURCE_HASH_CHANGED');\n" : '')
    + "  const hostCheckedAtUtc = new Date().toISOString();");
  transport = replaceOnce(transport,
    '  if (config.container !== "openpulse-entity-task1-headcontrol-20261019" || config.database !== "task1_headcontrol_20261019")',
    '  if (config.container !== ' + JSON.stringify(target.container) + ' || config.database !== ' + JSON.stringify(target.database) + ')');
  transport = replaceOnce(transport, '  if (!record(inspection) || !record(inspection.HostConfig) || !record(inspection.Config)',
    '  if (!record(inspection) || inspection.Id !== receipt.containerId || !record(inspection.State) || inspection.State.Running !== true\n'
      + '    || !record(inspection.HostConfig) || !record(inspection.Config)');
  transport = replaceOnce(transport, '  const trace: SqlTrace[] = [];',
    "  const containerUtc = execFileSync('/usr/bin/docker', [...docker, 'exec', config.container, 'date', '-u', '+%Y-%m-%dT%H:%M:%S.%NZ'], {encoding:'utf8'}).trim();\n"
      + "  utc.parse(containerUtc);\n  const trace: SqlTrace[] = [];");
  const catalogSql = "SELECT jsonb_build_object("
    + "'personSurfaceTable',CASE WHEN pg_catalog.to_regclass('public.entity_person_name_surfaces') IS NOT NULL THEN 'public.entity_person_name_surfaces' ELSE NULL END,"
    + "'personPublisher',CASE WHEN pg_catalog.to_regprocedure('public.publish_person_identities(jsonb)') IS NOT NULL THEN 'public.publish_person_identities(jsonb)' ELSE NULL END,"
    + "'surfacesPresent',pg_catalog.to_regclass('public.entity_person_name_surfaces') IS NOT NULL,"
    + "'publisherPresent',pg_catalog.to_regprocedure('public.publish_person_identities(jsonb)') IS NOT NULL,"
    + "'sqlUtc',pg_catalog.clock_timestamp(),"
    + "'logLinePrefix',pg_catalog.current_setting('log_line_prefix'),"
    + "'logTimezone',pg_catalog.current_setting('log_timezone'))";
  transport = replaceOnce(transport, '  const fetcher: typeof fetch = async (input, init) => {',
    '  const catalogPreflight = z.object({personSurfaceTable:z.literal(' + (mode === 'candidate' ? "'public.entity_person_name_surfaces'" : 'null') + '),\n'
      + '    personPublisher:z.literal(' + (mode === 'candidate' ? "'public.publish_person_identities(jsonb)'" : 'null') + '),\n'
      + '    surfacesPresent:z.literal(' + String(mode === 'candidate') + '),publisherPresent:z.literal(' + String(mode === 'candidate') + '),\n'
      + "    sqlUtc:z.string().min(1),logLinePrefix:z.literal('%m|%p|%a|'),logTimezone:z.literal('UTC')})\n"
      + '    .parse(execute(' + JSON.stringify(catalogSql) + ", true, {kind:'read-sql',name:'person_catalog_preflight',method:'SELECT'}));\n"
      + '  const dateProvenance = {hostCheckedAtUtc,containerUtc,sqlUtc:catalogPreflight.sqlUtc};\n'
      + '  const fetcher: typeof fetch = async (input, init) => {');
  transport = replaceOnce(transport, '  return { db, trace, inspection, readSql:',
    '  return { db, trace, inspection, receipt, receiptFileSha256, catalogPreflight, dateProvenance, readSql:');

  let launcher = launcherBytes.toString('utf8');
  launcher = replaceOnce(launcher,
    "if (process.env.PERSON_TASK1_COHORT_GATE !== 'clone1-applied-catalog-pass') throw new Error('ROOT_GATE1_PASS_REQUIRED');",
    executionGate + '\n'
      + 'const deadlineMillis = Date.parse(' + JSON.stringify(binding.freshness.deadlineUtc) + ');\n'
      + 'const minimumReserveSeconds = ' + String(binding.freshness.minimumSequenceSeconds[mode]) + ';\n'
      + "const reserveSeconds = Number(process.env.PERSON_TASK1_CAPTURE_RESERVE_SECONDS ?? minimumReserveSeconds);\n"
      + "const marginSeconds = Number(process.env.PERSON_TASK1_CAPTURE_MARGIN_SECONDS ?? '" + binding.freshness.minimumMarginSeconds + "');\n"
      + "if (!Number.isSafeInteger(reserveSeconds) || reserveSeconds < minimumReserveSeconds || !Number.isSafeInteger(marginSeconds) || marginSeconds < " + binding.freshness.minimumMarginSeconds + ") throw new Error('FRESHNESS_RESERVE_MAY_ONLY_INCREASE');\n"
      + 'const deadlineCheckedMillis = Date.now();\n'
      + 'const latestSafeStartMillis = deadlineMillis - (reserveSeconds + marginSeconds) * 1000;\n'
      + "if (deadlineCheckedMillis >= latestSafeStartMillis) throw new Error('NO_GO_FRESHNESS_DEADLINE:' + new Date(latestSafeStartMillis).toISOString());\n"
      + "const deadlineGate = {decision:'GO' as const,checkedAtUtc:new Date(deadlineCheckedMillis).toISOString(),deadlineUtc:new Date(deadlineMillis).toISOString(),\n"
      + '  minimumReserveSeconds,reserveSeconds,marginSeconds,remainingSeconds:(deadlineMillis-deadlineCheckedMillis)/1000,latestSafeStartUtc:new Date(latestSafeStartMillis).toISOString()};');
  launcher = replaceOnce(launcher, JSON.stringify(join(comparatorFrozenRoot, 'cohort-reader-outputs.json')), JSON.stringify(binding.frozen.outputs.path));
  launcher = replaceOnce(launcher, JSON.stringify(comparatorFrozenOutputsHash), JSON.stringify(frozenOutputsHash));
  launcher = replaceOnce(launcher, JSON.stringify(oldOutput), JSON.stringify(output));
  launcher = replaceOnce(launcher, JSON.stringify(oldComparison), JSON.stringify(comparison));
  launcher = replaceOnce(launcher,
    '{"container":"openpulse-entity-task1-headcontrol-20261019","database":"task1_headcontrol_20261019"}', JSON.stringify(target));
  if (mode === 'candidate') launcher = launcher.replaceAll('mode:"head"', 'mode:"candidate"');
  if (comparatorBlock(capture) !== comparatorBlock(captureBytes.toString('utf8'))
    || launcherChecks(launcher) !== launcherChecks(launcherBytes.toString('utf8'))
    || mode === 'head' && launcherComparison(launcher) !== launcherComparison(launcherBytes.toString('utf8'))) {
    throw new Error('ORIGINAL_COMPARISON_BYTES_CHANGED');
  }
  const plumbingCapture = capture, plumbingTransport = transport, plumbingLauncher = launcher;

  // Item 5 instrumentation is deliberately layered separately from the plumbing-only files.
  transport = replaceOnce(transport, "import { z } from 'zod';",
    "import { z } from 'zod';\nimport { createQueryLatencyMonitor } from './capture-telemetry';");
  transport = replaceOnce(transport, '  const trace: SqlTrace[] = [];',
    '  const trace: SqlTrace[] = [];\n  const queryTiming = createQueryLatencyMonitor(config);');
  transport = replaceOnce(transport, '    const queryId = ', '    queryTiming.assertNoLatencyFailure();\n    const queryId = ');
  transport = replaceOnce(transport, '    finally { item.completedAt = new Date().toISOString(); }',
    '    finally { item.completedAt = new Date().toISOString(); queryTiming.afterQuery(item); }');
  transport = replaceOnce(transport, '  return { db, trace, inspection, receipt,',
    '  return { db, trace, inspection, assertNoLatencyFailure: queryTiming.assertNoLatencyFailure, receipt,');
  capture = replaceOnce(capture, "import { writeFileSync } from 'node:fs';",
    "import { writeFileSync } from 'node:fs';\nimport type { CaptureTelemetry } from './capture-telemetry';");
  capture = replaceOnce(capture, 'frozenOutputs: ReadonlyArray<{ label: string; serialization: string }>) {',
    'frozenOutputs: ReadonlyArray<{ label: string; serialization: string }>, telemetry: CaptureTelemetry) {');
  capture = replaceOnce(capture, '      cohort, outputs: results, sqlTrace:',
    '      operationTimings: telemetry.operations,\n      cohort, outputs: results, sqlTrace:');
  capture = replaceOnce(capture, '    const now = Date.now();\n    try {',
    '    const now = Date.now();\n    const operationTiming = telemetry.begin(label, now, transport.trace.length);\n    try {');
  capture = replaceOnce(capture, '      const serialization = JSON.stringify(value);',
    '      transport.assertNoLatencyFailure();\n      const serialization = JSON.stringify(value);');
  capture = replaceOnce(capture, "      persist('PARTIAL');\n      return value;",
    "      telemetry.complete(operationTiming, transport.trace.length);\n      persist('PARTIAL');\n      return value;");
  capture = replaceOnce(capture, "    } catch (error) {\n      failedGate = label",
    "    } catch (error) {\n      telemetry.complete(operationTiming, transport.trace.length, error);\n      failedGate = label");
  launcher = replaceOnce(launcher, "import { captureCohortReaders } from './capture-cohort-readers';",
    "import { captureCohortReaders } from './capture-cohort-readers';\nimport { createCaptureTelemetry } from './capture-telemetry';");
  launcher = replaceOnce(launcher, "if (existsSync(output) || existsSync(comparison))",
    "if ([output,comparison," + [telemetryOutput, rawLogOutput, attestationOutput].map(value => JSON.stringify(value)).join(',') + "].some(file => existsSync(file)))");
  launcher = replaceOnce(launcher, 'try {\n  const result = await captureCohortReaders(transport, output, frozen.outputs);',
    'const telemetry = createCaptureTelemetry({ ...' + JSON.stringify({ mode, target, output: telemetryOutput, rawLogOutput,
      captureOutput: output, comparisonOutput: comparison, attestationOutput,
      frozenFreezeReceipt: binding.frozen.freezeReceipt.path, frozenDumpSha256: frozenDumpHash })
      + ', deadlineGate, expectedLabels: frozen.outputs.map(row => row.label) });\n'
      + 'try {\n  const result = await captureCohortReaders(transport, output, frozen.outputs, telemetry);');
  launcher += "const telemetryReport = telemetry.finalize(transport);\n"
    + "console.log(JSON.stringify({nativeTelemetryStatus:telemetryReport.status,output:" + JSON.stringify(telemetryOutput) + "}));\n"
    + "if (telemetryReport.status !== 'MEASURED') process.exitCode = 1;\n";
  if (comparatorBlock(capture) !== comparatorBlock(captureBytes.toString('utf8'))
    || launcherChecks(launcher) !== launcherChecks(launcherBytes.toString('utf8'))) throw new Error('INSTRUMENTATION_CHANGED_COMPARATOR');
  const previousRegions = literalRegions(captureBytes.toString('utf8'), launcherBytes.toString('utf8'));
  const generatedRegions = literalRegions(capture, launcher);
  const regionChecks = previousRegions.map((previous, index) => {
    const generated = generatedRegions[index];
    const matched = generated?.id === previous.id && generated.bytes === previous.bytes
      && generated.sha256 === previous.sha256;
    if (!matched && !(mode === 'candidate' && previous.id === 'launcher_original_comparison_tail')) {
      throw new Error('LITERAL_READER_OR_COMPARISON_BYTES_CHANGED:' + previous.id);
    }
    return { id: previous.id, previous, generated, matched,
      candidateMetadataOnlyException: mode === 'candidate' && previous.id === 'launcher_original_comparison_tail' };
  });
  return { capture, transport, launcher, plumbingCapture, plumbingTransport, plumbingLauncher,
    regionChecks, output, comparison, telemetryOutput, rawLogOutput, attestationOutput, receiptFile };
}

/** Generates review artifacts only; this function never constructs a transport or invokes a runner. */
export function prepareTask1CohortRunner(inputMode: Task1CohortMode, inputPurpose: 'capture-review', bindingPath: string) {
  const binding = loadBaselineBinding(bindingPath);
  loadSqlCoverage(binding);
  const { workspace, approvedHead } = binding;
  const fixtureRoot = join(workspace, '__tests__/fixtures/person-identities');
  const reviewRoot = binding.runs.reviewRoot;
  const comparatorRoot = binding.runs.comparatorRoot;
  const comparatorHashes = binding.runs.comparatorHashes;
  const approvedMigration = binding.migration.sha256;
  const frozenDumpHash = binding.frozen.dump.sha256;
  const frozenOutputsHash = binding.frozen.outputs.sha256;
  const mode = modeSchema.parse(inputMode);
  purposeSchema.parse(inputPurpose);
  const target = binding.runs.targets[mode];
  const commandLedger: CommandResult[] = [];
  function run(command: string, args: string[], allowDiff = false): Buffer {
    try {
      const stdout = execFileSync(command, args, { cwd: workspace, maxBuffer: 32_000_000 });
      commandLedger.push({ command, args, cwd: workspace, exitCode: 0, stdoutSha256: hash(stdout) });
      return stdout;
    } catch (error) {
      if (allowDiff && record(error) && error.status === 1 && Buffer.isBuffer(error.stdout)) {
        commandLedger.push({ command, args, cwd: workspace, exitCode: 1, stdoutSha256: hash(error.stdout) });
        return error.stdout;
      }
      throw error;
    }
  }
  const head = run('/usr/bin/git', ['rev-parse', 'HEAD']).toString('utf8').trim();
  if (head !== approvedHead) throw new Error('HEAD_CONTROL_SOURCE_CHANGED');
  if (hash(readFileSync(binding.migration.path)) !== approvedMigration) {
    throw new Error('APPROVED_MIGRATION_HASH_CHANGED');
  }
  const captureBytes = readFileSync(join(comparatorRoot, 'capture-cohort-readers.ts'));
  const transportBytes = readFileSync(join(comparatorRoot, 'local-sql-transport.ts'));
  const launcherBytes = readFileSync(join(comparatorRoot, 'run-cohort-capture.mts'));
  const frozenBytes = readFileSync(binding.frozen.outputs.path);
  if (hash(captureBytes) !== comparatorHashes.capture || hash(transportBytes) !== comparatorHashes.transport
    || hash(launcherBytes) !== comparatorHashes.launcher || hash(frozenBytes) !== frozenOutputsHash) {
    throw new Error('COMPARATOR_OR_FROZEN_SOURCE_HASH_CHANGED');
  }
  const frozen = frozenSchema.parse(JSON.parse(frozenBytes.toString('utf8')) as unknown);
  if (new Set(frozen.outputs.map(output => output.label)).size !== 236
    || frozen.outputs.some(output => hash(output.serialization) !== output.sha256)) throw new Error('FROZEN_SERIALIZATION_HASH_INVALID');
  const runnerRoot = join(reviewRoot, mode + '-reader-runner');
  const plumbingRoot = join(reviewRoot, mode + '-plumbing-only');
  if (existsSync(runnerRoot) || existsSync(plumbingRoot)) throw new Error('READER_REVIEW_ALREADY_EXISTS');

  const headPaths = run('/usr/bin/git', ['ls-tree', '-r', '--name-only', approvedHead, '--', 'lib', 'types'])
    .toString('utf8').trim().split('\n').filter(Boolean).sort();
  const rawPaths = ['lib', 'types'].flatMap(name => existsSync(join(workspace, name)) ? collectSources(join(workspace, name)) : [])
    .map(filename => filename.slice(workspace.length + 1)).sort();
  const headSources = new Map(headPaths.map(path => [path, run('/usr/bin/git', ['show', approvedHead + ':' + path])]));
  const rawSources = new Map(rawPaths.map(path => [path, readFileSync(join(workspace, path))]));
  const overlays = new Set<string>(proposedTask1Overlays);
  const differences: SourceDifference[] = [...new Set([...headPaths, ...rawPaths])].sort().flatMap(path => {
    const pinned = headSources.get(path), raw = rawSources.get(path);
    if (pinned && raw && hash(pinned) === hash(raw)) return [];
    return [{ path, state: !pinned ? 'added' : !raw ? 'deleted' : 'modified',
      headSha256: pinned ? hash(pinned) : null, rawSha256: raw ? hash(raw) : null,
      classification: path === 'lib/entities/person-research.ts' ? 'task1-transitive-dependency'
        : overlays.has(path) ? 'proposed-task1-overlay' : 'unrelated-workspace-extra' }];
  });
  const extraPaths = differences.filter(row => row.classification === 'unrelated-workspace-extra').map(row => row.path);
  // Report the raw workspace before assembling the pinned candidate.
  writeShared(join(reviewRoot, 'raw-versus-head-source-comparison.json'), {
    pinnedHead: approvedHead, rawSourceCount: rawPaths.length, headSourceCount: headPaths.length, differences,
    unrelatedWorkspaceExtras: extraPaths,
    dependencyEvidence: 'repository -> connectors/people -> person-identity -> person-research; adapters and discovery are not required by these reader imports',
    excludedHttpRoute: { path: 'app/api/entities/discovery/route.ts', classification: 'route-exact-authorisation-under-review-not-captured',
      rawSha256: hash(readFileSync(join(workspace, 'app/api/entities/discovery/route.ts'))),
      headSha256: hash(run('/usr/bin/git', ['show', approvedHead + ':app/api/entities/discovery/route.ts'])),
      capturedByCohort: false },
  });
  for (const path of proposedTask1Overlays) {
    if (!rawSources.has(path) || !differences.some(row => row.path === path)) throw new Error('PROPOSED_OVERLAY_MISSING_OR_UNCHANGED:' + path);
  }
  const candidateSources = new Map(headSources);
  for (const path of proposedTask1Overlays) candidateSources.set(path, rawSources.get(path)!);
  const selectedSources = mode === 'head' ? headSources : candidateSources;
  const sourceManifest: SourceHash[] = [...selectedSources].sort(([left], [right]) => left.localeCompare(right))
    .map(([path, bytes]) => {
      writeNew(join(runnerRoot, path), bytes);
      return { path, sha256: hash(bytes) };
    });
  writeShared(join(reviewRoot, 'reviewed-task1-source-overlays.json'), {
    pinnedHead: approvedHead, candidateSourceCount: candidateSources.size, exactOverlayCount: proposedTask1Overlays.length,
    exactAuthorisationScopeStatus: 'PENDING_FOUNDER_REVIEW_FOR_FIVE_PATHS',
    exactGrantNotEstablished: ['lib/entities/connections.ts','lib/entities/discovery.ts','lib/entities/evidence.ts',
      'lib/entities/identity-source.ts','lib/entities/person-research.ts'],
    overlays: differences.filter(row => overlays.has(row.path)), rawExtrasReportedBeforeAssembly: true,
    rawExtrasExcludedFromCandidate: extraPaths, headSourceCount: headSources.size,
  });
  const { capture, transport, launcher, plumbingCapture, plumbingTransport, plumbingLauncher,
    regionChecks, output, comparison, telemetryOutput, rawLogOutput, attestationOutput, receiptFile } = generateTask1CohortArtifacts(mode, binding, {
    capture: captureBytes.toString('utf8'), transport: transportBytes.toString('utf8'), launcher: launcherBytes.toString('utf8'),
  });
  writeNew(join(plumbingRoot, 'capture-cohort-readers.ts'), plumbingCapture);
  writeNew(join(plumbingRoot, 'local-sql-transport.ts'), plumbingTransport);
  writeNew(join(plumbingRoot, 'run-cohort-capture.mts'), plumbingLauncher);
  writeNew(join(reviewRoot, mode + '-literal-region-hashes.json'), JSON.stringify({
    status: mode === 'head' ? 'ALL_19_REGIONS_BYTE_IDENTICAL' : 'READER_AND_CHECK_REGIONS_BYTE_IDENTICAL',
    previousRoot: comparatorRoot, generatedRoot: runnerRoot, callbackCount: 14, checks: regionChecks,
    boundaryConvention: 'UTF-8 byte offsets; start inclusive, end exclusive; literal source with no normalization',
  }, null, 2) + '\n');
  writeNew(join(runnerRoot, 'capture-cohort-readers.ts'), capture);
  writeNew(join(runnerRoot, 'local-sql-transport.ts'), transport);
  writeNew(join(runnerRoot, 'run-cohort-capture.mts'), launcher);
  writeNew(join(runnerRoot, 'capture-telemetry.ts'), readFileSync(join(fixtureRoot, 'task1-capture-telemetry.ts')));
  for (const dependency of ['task1-baseline-binding.mjs', 'task1-baseline-binding.d.mts', 'task1-sql-coverage.mts',
    'baseline-bindings/schema.json']) {
    writeNew(join(runnerRoot, dependency), readFileSync(join(fixtureRoot, dependency)));
  }
  writeNew(join(runnerRoot, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target:'ES2017',module:'esnext',moduleResolution:'bundler',lib:['dom','dom.iterable','esnext'],
      jsx:'react-jsx',allowJs:true,strict:true,noEmit:true,esModuleInterop:true,skipLibCheck:true,resolveJsonModule:true,paths:{'@/*':['./*']} },
    include:['capture-cohort-readers.ts','capture-telemetry.ts','local-sql-transport.ts','run-cohort-capture.mts'],
  }, null, 2) + '\n');
  writeNew(join(runnerRoot, 'package.json'), JSON.stringify({ private:true,type:'module' }) + '\n');
  symlinkSync(join(workspace, 'node_modules'), join(runnerRoot, 'node_modules'), 'dir');
  for (const name of ['lib', 'types', 'node_modules']) {
    symlinkSync(join(runnerRoot, name), join(plumbingRoot, name), 'dir');
  }
  function diffFiles(fromRoot: string, toRoot: string, names: string[]): Buffer {
    return Buffer.concat(names.map(name => run('/usr/bin/diff', ['-u', '--label', fromRoot + '/' + name,
      '--label', toRoot + '/' + name, join(fromRoot, name), join(toRoot, name)], true)));
  }
  writeNew(join(reviewRoot, mode + '-plumbing.diff'), diffFiles(comparatorRoot, plumbingRoot,
    ['capture-cohort-readers.ts', 'local-sql-transport.ts', 'run-cohort-capture.mts']));
  const instrumentationDiff = diffFiles(plumbingRoot, runnerRoot, ['capture-cohort-readers.ts', 'local-sql-transport.ts', 'run-cohort-capture.mts']);
  const helperDiff = run('/usr/bin/diff', ['-u', '--label', '/dev/null', '--label', runnerRoot + '/capture-telemetry.ts',
    '/dev/null', join(runnerRoot, 'capture-telemetry.ts')], true);
  writeNew(join(reviewRoot, mode + '-instrumentation.diff'), Buffer.concat([instrumentationDiff, helperDiff]));
  if (mode === 'candidate' && existsSync(join(reviewRoot, 'head-reader-runner'))) {
    writeNew(join(reviewRoot, 'candidate-versus-head.diff'), diffFiles(join(reviewRoot, 'head-reader-runner'), runnerRoot,
      ['capture-cohort-readers.ts', 'local-sql-transport.ts', 'run-cohort-capture.mts', 'capture-telemetry.ts']));
  }
  const receipt = { status:'PREPARED_ONLY' as const, mode, purpose:'capture-review', target, head, migrationSha256:approvedMigration,
    comparatorRoot, comparatorHashes, frozenOutputsSha256:frozenOutputsHash, frozenDumpSha256:frozenDumpHash,
    generatedCaptureSha256:hash(capture), generatedTransportSha256:hash(transport), generatedLauncherSha256:hash(launcher),
    captureComparatorByteIdentical:true, launcherChecksByteIdentical:true, headLauncherComparisonByteIdentical:mode === 'head',
    candidateModeMetadataOnlyChange:mode === 'candidate', rawSourceCount:rawPaths.length, headSourceCount:headSources.size,
    sourceManifest, sourceOverlays:mode === 'candidate' ? differences.filter(row => overlays.has(row.path)) : [],
    unrelatedWorkspaceExtras:extraPaths, output, comparison, telemetryOutput, rawLogOutput, attestationOutput,
    runtimeReceiptFile:receiptFile, runnerRoot, plumbingRoot, noDatabaseOperationPerformed:true, approvalVariablesSet:false };
  writeNew(join(runnerRoot, 'preparation-receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  writeNew(join(reviewRoot, mode + '-generation-command-ledger.json'), JSON.stringify(commandLedger, null, 2) + '\n');
  return receipt;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] !== 'prepare') throw new Error('ONLY_OFFLINE_PREPARATION_IS_AVAILABLE');
  if (process.argv.length !== 7 || process.argv[5] !== '--baseline-binding' || !process.argv[6]) {
    throw new Error('EXPLICIT_BASELINE_BINDING_ARGUMENT_REQUIRED');
  }
  const receipt = prepareTask1CohortRunner(modeSchema.parse(process.argv[3]), purposeSchema.parse(process.argv[4]), process.argv[6]);
  console.log(JSON.stringify({ status:receipt.status, mode:receipt.mode, runnerRoot:receipt.runnerRoot,
    sourceFiles:receipt.sourceManifest.length, overlayFiles:receipt.sourceOverlays.length, rawExtras:receipt.unrelatedWorkspaceExtras }));
}
