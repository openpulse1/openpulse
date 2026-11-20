import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { BaselineBinding } from './task1-baseline-binding.mjs';

const statementSchema = z.object({
  index: z.number().int().positive(),
  queryId: z.string().regex(/^task1-query-\d{6}$/u),
  kind: z.enum(['rpc', 'table', 'read-sql']),
  name: z.string().min(1),
  method: z.string().min(1),
  sql: z.string().min(1),
  sqlSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  multiLine: z.boolean(),
}).passthrough();
const coverageStatementSchema = statementSchema.extend({
  requiredObservedAt: z.boolean(),
  exemptionReason: z.string().min(1).nullable(),
});
const totalsSchema = z.object({
  distinct: z.literal(192), required: z.literal(19), exempt: z.literal(173),
});
const sourceManifestSchema = z.object({
  distinctTotal: z.number().int().positive(), statements: z.array(statementSchema),
}).passthrough();
const coverageManifestSchema = z.object({
  distinctTotal: z.number().int().positive(), statements: z.array(coverageStatementSchema),
  timingCoverageTotals: totalsSchema,
}).passthrough();
type Statement = z.infer<typeof statementSchema>;
type CoverageStatement = z.infer<typeof coverageStatementSchema>;
export interface ResultTimingCoverage {
  kind: Statement['kind'];
  name: string;
  requiredObservedAt: boolean;
  exemptionReason: string | null;
}
export interface SqlCoverage {
  map: Map<string, ResultTimingCoverage>;
  totals: { distinct: 192; required: 19; exempt: 173 };
}
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

function statementIdentity(statement: Statement, sql: string): string {
  return JSON.stringify([statement.index, statement.queryId, statement.kind, statement.name,
    statement.method, sql, statement.multiLine]);
}

function indexStatements(statements: Statement[], differing: Set<string>): Map<string, Statement> {
  const byId = new Map<string, Statement>();
  const hashes = new Set<string>();
  for (const statement of statements) {
    if (byId.has(statement.queryId) || hashes.has(statement.sqlSha256)
      || hash(statement.sql) !== statement.sqlSha256) differing.add(statement.queryId);
    byId.set(statement.queryId, statement);
    hashes.add(statement.sqlSha256);
  }
  return byId;
}

/** Pure admission check: only the two bound register versions may change from v1 SQL. */
export function validateSqlCoverageManifest(binding: BaselineBinding, sourceValue: unknown,
  coverageValue: unknown, v1SourceValue: unknown, v1CoverageValue: unknown): SqlCoverage {
  const source = sourceManifestSchema.parse(sourceValue);
  const coverage = coverageManifestSchema.parse(coverageValue);
  const v1Source = sourceManifestSchema.parse(v1SourceValue);
  const v1Coverage = coverageManifestSchema.parse(v1CoverageValue);
  const differing = new Set<string>();
  const sourceById = indexStatements(source.statements, differing);
  const coverageById = indexStatements(coverage.statements, differing);
  const v1SourceById = indexStatements(v1Source.statements, differing);
  indexStatements(v1Coverage.statements, differing);
  const v1CoverageById = new Map(v1Coverage.statements.map(statement => [statement.queryId, statement]));
  const oldVersions = binding.sqlCoverage.v1Versions;
  const newVersions = binding.sqlCoverage.versions;
  const replacements = new Map([
    [oldVersions.institutions, newVersions.institutions],
    [oldVersions.organisations, newVersions.organisations],
  ]);
  // Both hashes contain only hexadecimal characters; simultaneous replacement avoids cascades.
  const versionPattern = new RegExp([...replacements.keys()].join('|'), 'gu');
  const rebind = (sql: string) => binding.baselineVersion === 'v2'
    ? sql.replace(versionPattern, value => replacements.get(value) ?? value) : sql;
  for (const [position, reference] of v1Coverage.statements.entries()) {
    const original = v1SourceById.get(reference.queryId);
    const statement = coverageById.get(reference.queryId) as CoverageStatement | undefined;
    const sourceStatement = sourceById.get(reference.queryId);
    if (!original || !statement || !sourceStatement
      || statementIdentity(reference, reference.sql) !== statementIdentity(original, original.sql)
      || statementIdentity(statement, statement.sql) !== statementIdentity(sourceStatement, sourceStatement.sql)
      || statementIdentity(statement, statement.sql) !== statementIdentity(reference, rebind(reference.sql))
      || statement.requiredObservedAt !== reference.requiredObservedAt
      || statement.exemptionReason !== reference.exemptionReason
      || coverage.statements[position]?.queryId !== reference.queryId
      || source.statements[position]?.queryId !== reference.queryId
      || v1Source.statements[position]?.queryId !== reference.queryId) differing.add(reference.queryId);
    if (reference.requiredObservedAt ? reference.exemptionReason !== null
      : typeof reference.exemptionReason !== 'string' || !reference.exemptionReason.trim()) differing.add(reference.queryId);
  }
  for (const statement of [...source.statements, ...coverage.statements]) {
    if (!v1CoverageById.has(statement.queryId)) differing.add(statement.queryId);
  }
  if (differing.size) throw new Error('SQL_COVERAGE_STATEMENTS_DIFFER:' + [...differing].sort().join(','));
  const required = coverage.statements.filter(statement => statement.requiredObservedAt).length;
  const exempt = coverage.statements.length - required;
  const totals = coverage.timingCoverageTotals;
  if (required !== totals.required || exempt !== totals.exempt
    || source.distinctTotal !== totals.distinct
    || coverage.distinctTotal !== totals.distinct || source.statements.length !== totals.distinct
    || v1Source.distinctTotal !== totals.distinct || v1Source.statements.length !== totals.distinct
    || v1Coverage.distinctTotal !== totals.distinct || v1Coverage.statements.length !== totals.distinct
    || totals.distinct !== binding.sqlCoverage.totals.distinct
    || totals.required !== binding.sqlCoverage.totals.required
    || totals.exempt !== binding.sqlCoverage.totals.exempt) {
    throw new Error('EXACT_19_REQUIRED_173_EXEMPT_TIMING_COVERAGE_REQUIRED');
  }
  return { map: new Map(coverage.statements.map(statement => [statement.sqlSha256, {
    kind: statement.kind, name: statement.name, requiredObservedAt: statement.requiredObservedAt,
    exemptionReason: statement.exemptionReason,
  }])), totals };
}

function readBoundManifest(reference: { path: string; sha256: string }): unknown {
  // Frozen bindings retain their original paths. Only these two exact files moved.
  const originalRoot = '/home/lunga/openpulse/__tests__/fixtures/person-identities/';
  const archivedPaths = new Map([
    [originalRoot + 'telemetry-rehearsal-20261020/statement-manifest.json',
      '/home/lunga/openpulse-evidence/repo-archive-20261106/tree/__tests__/fixtures/person-identities/telemetry-rehearsal-20261020/statement-manifest.json'],
    [originalRoot + 'baseline-bindings/v1-coverage-manifest.json',
      '/home/lunga/openpulse-evidence-private/main-reconcile-20261108/tree/__tests__/fixtures/person-identities/baseline-bindings/v1-coverage-manifest.json'],
  ]);
  const bytes = readFileSync(archivedPaths.get(reference.path) ?? reference.path);
  if (hash(bytes) !== reference.sha256) throw new Error('SQL_COVERAGE_MANIFEST_HASH_MISMATCH:' + reference.path);
  return JSON.parse(bytes.toString('utf8')) as unknown;
}

export function loadSqlCoverage(binding: BaselineBinding): SqlCoverage {
  const { manifest, coverageManifest, v1Manifest, v1CoverageManifest } = binding.sqlCoverage;
  return validateSqlCoverageManifest(binding, readBoundManifest(manifest), readBoundManifest(coverageManifest),
    readBoundManifest(v1Manifest), readBoundManifest(v1CoverageManifest));
}
