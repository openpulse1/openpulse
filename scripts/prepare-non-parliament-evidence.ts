#!/usr/bin/env tsx
import { parseArgs } from 'node:util';
import { prepareReconciliation, verifyReconciliationPackage, writeReconciliationPackage } from '../lib/entities/non-parliament-evidence';

function main(): void {
  const { positionals, values } = parseArgs({ args: process.argv.slice(2), allowPositionals: true,
    options: { output: { type: 'string' } }, strict: true, tokens: true });
  const [command, first, second, third] = positionals;
  if (process.argv.filter(value => value === '--output' || value.startsWith('--output=')).length > 1) throw new Error('DUPLICATE_OUTPUT_OPTION');
  if (command === 'prepare' && positionals.length === 3 && values.output) {
    const pkg = prepareReconciliation(first, second);
    writeReconciliationPackage(pkg, values.output);
    process.stdout.write(JSON.stringify({ package_sha256: pkg.package_sha256, supported: pkg.supported_count,
      unresolved: pkg.unresolved_count, unchanged: pkg.unchanged_count, output: values.output }) + '\n');
    return;
  }
  if ((command === 'verify' || command === 'summary') && positionals.length === 4 && !values.output) {
    const result = verifyReconciliationPackage(first, second, third);
    if (!result.valid || !result.package) {
      process.stdout.write(JSON.stringify({ valid: false, errors: result.errors }) + '\n');
      process.exitCode = 1;
      return;
    }
    const pkg = result.package;
    process.stdout.write(JSON.stringify(command === 'verify' ? { valid: true, package_sha256: pkg.package_sha256, entities: pkg.census_entity_count }
      : { version: pkg.package_version, supported: pkg.supported_count, unsupported: pkg.unsupported_count,
        unresolved: pkg.unresolved_count, unchanged: pkg.unchanged_count,
        proposals: pkg.entries.filter(entry => entry.identity), sources: pkg.sources.map(({ key, state, error }) => ({ key, state, error })) }, null, 2) + '\n');
    return;
  }
  process.stderr.write('Usage:\n  prepare <census.json> <captures.json> --output <package.json>\n  verify <package.json> <census.json> <captures.json>\n  summary <package.json> <census.json> <captures.json>\n');
  process.exitCode = 2;
}
try { main(); } catch (error) {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
  process.exitCode = 1;
}
