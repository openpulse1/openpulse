import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const schemaPath = fileURLToPath(new URL('./baseline-bindings/schema.json', import.meta.url));
const referencePath = '/home/lunga/openpulse-evidence-private/main-reconcile-20261108/tree/__tests__/fixtures/person-identities/baseline-bindings/v1.json';

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function validateShape(value, schema, path) {
  if (schema.type === 'object') {
    requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), 'BINDING_OBJECT_REQUIRED:' + path);
    for (const name of schema.required) requireValue(Object.hasOwn(value, name), 'BINDING_FIELD_REQUIRED:' + path + '.' + name);
    for (const [name, item] of Object.entries(value)) {
      requireValue(Object.hasOwn(schema.properties, name), 'BINDING_FIELD_UNKNOWN:' + path + '.' + name);
      validateShape(item, schema.properties[name], path + '.' + name);
    }
  } else if (schema.type === 'integer') {
    requireValue(Number.isSafeInteger(value), 'BINDING_INTEGER_REQUIRED:' + path);
  } else {
    requireValue(typeof value === 'string' && value.length >= schema.minLength, 'BINDING_STRING_REQUIRED:' + path);
    if (schema.pattern) requireValue(new RegExp(schema.pattern, 'u').test(value), 'BINDING_FORMAT_INVALID:' + path);
  }
  if (Object.hasOwn(schema, 'const')) requireValue(value === schema.const, 'BINDING_CONSTANT_CHANGED:' + path);
  if (schema.enum) requireValue(schema.enum.includes(value), 'BINDING_VERSION_INVALID:' + path);
}

function utcMicros(value) {
  requireValue(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/u.test(value), 'BINDING_UTC_REQUIRED');
  const milliseconds = Date.parse(value);
  requireValue(Number.isFinite(milliseconds), 'BINDING_UTC_INVALID');
  const date = new Date(milliseconds).toISOString();
  requireValue(date.slice(0, 19) === value.slice(0, 19), 'BINDING_UTC_INVALID');
  const fraction = /\.(\d+)(?:Z|\+00:00)$/u.exec(value)?.[1] ?? '';
  return milliseconds * 1000 + Number(fraction.padEnd(6, '0').slice(3));
}

/** Validates data only; it never refreshes sources or writes a binding. */
export function validateBaselineBinding(value) {
  const schema = JSON.parse(readFileSync(schemaPath, 'utf8'));
  validateShape(value, schema, 'binding');
  const freeze = utcMicros(value.frozen.freezeReceipt.capturedAtUtc);
  const deadline = utcMicros(value.freshness.deadlineUtc);
  requireValue(deadline >= freeze, 'BINDING_DEADLINE_BEFORE_FREEZE');
  requireValue(Number.isFinite(Date.parse(value.frozen.dumpHeaderTimestamp + 'Z'))
    && new Date(Date.parse(value.frozen.dumpHeaderTimestamp + 'Z')).toISOString().slice(0, 19) === value.frozen.dumpHeaderTimestamp,
  'BINDING_DUMP_HEADER_INVALID');
  for (const mode of ['head', 'candidate']) {
    const reservation = value.freshness.minimumSequenceSeconds[mode] + value.freshness.minimumMarginSeconds;
    requireValue(utcMicros(value.freshness.latestSafeStartUtc[mode]) === deadline - reservation * 1_000_000,
      'BINDING_LATEST_SAFE_START_INCONSISTENT:' + mode);
  }
  for (const item of [value.frozen.dump, value.frozen.records, value.frozen.outputs, value.frozen.freezeReceipt])
    requireValue(item.path.startsWith(value.frozen.root + '/'), 'BINDING_FROZEN_PATH_OUTSIDE_ROOT');
  const bytes = readFileSync(referencePath);
  requireValue(createHash('sha256').update(bytes).digest('hex') === '01da39c90557ea3beb89fbc1fbd4f6622170158731237ec8ff2637d54cd08e14', 'V1_REFERENCE_HASH_MISMATCH');
  const reference = JSON.parse(bytes.toString('utf8'));
  for (const name of ['v1Manifest', 'v1CoverageManifest']) {
    const expected = reference.sqlCoverage[name], actual = value.sqlCoverage[name];
    requireValue(actual.path === expected.path && actual.sha256 === expected.sha256, 'BINDING_V1_REFERENCE_CHANGED:' + name);
  }
  for (const name of ['institutions', 'organisations'])
    requireValue(value.sqlCoverage.v1Versions[name] === reference.sqlCoverage.v1Versions[name], 'BINDING_V1_VERSION_CHANGED:' + name);
  if (value.baselineVersion === 'v1') {
    requireValue(isDeepStrictEqual(value, reference), 'BINDING_V1_VALUES_CHANGED');
  }
  return value;
}

export function loadBaselineBinding(path) {
  requireValue(typeof path === 'string' && path.startsWith('/'), 'EXPLICIT_ABSOLUTE_BASELINE_BINDING_REQUIRED');
  return validateBaselineBinding(JSON.parse(readFileSync(path, 'utf8')));
}

export function requireBaselineBindingArgument(argv) {
  const positions = argv.flatMap((value, index) => value === '--baseline-binding' ? [index] : []);
  requireValue(positions.length === 1 && typeof argv[positions[0] + 1] === 'string'
    && argv[positions[0] + 1].startsWith('/'), 'EXACTLY_ONE_EXPLICIT_BASELINE_BINDING_REQUIRED');
  return argv[positions[0] + 1];
}
