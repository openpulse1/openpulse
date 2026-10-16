#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { preparePublicationPackage, summarizePackage, validateReleaseManifest, verifyPublicationPackage } from '../lib/knowledge/source-date-publication';

function main() {
  const { values, positionals, tokens } = parseArgs({ allowPositionals: true, tokens: true,
    options: { output: { type: 'string' }, 'checkpoint-dir': { type: 'string' }, 'max-docs': { type: 'string' }, progress: { type: 'boolean' } } });
  const [command, path] = positionals;
  if (positionals.length !== 2 || !['prepare', 'verify', 'validate', 'summary'].includes(command)) throw new Error('Usage: prepare-source-date-publication.ts prepare|verify|validate|summary FILE [--output FILE] [--checkpoint-dir DIR] [--max-docs N]');
  const names = tokens.flatMap(token => token.kind === 'option' ? [token.name] : []);
  if (new Set(names).size !== names.length || (command !== 'prepare' && names.length)) throw new Error('PUBLICATION_INVALID_OPTIONS');
  if (command === 'prepare') {
    if (!values.output || (values['max-docs'] !== undefined && !/^[1-9]\d{0,3}$/.test(values['max-docs']))) throw new Error('PUBLICATION_OUTPUT_AND_VALID_LIMIT_REQUIRED');
    const result = preparePublicationPackage({ manifestPath: path, outputPath: values.output, checkpointDir: values['checkpoint-dir'],
      maxDocuments: values['max-docs'] === undefined ? undefined : Number(values['max-docs']), progress: values.progress });
    process.stdout.write(JSON.stringify({ packageSha256: result.package.package_sha256, outputPath: result.outputPath, status: result.package.status,
      known: result.package.resolved_count, unknown: result.package.unresolved_count, conflicts: result.package.conflict_count, resumedGroups: result.resumedGroups }) + '\n');
    return;
  }
  if (command === 'validate') {
    const result = validateReleaseManifest(path); process.stdout.write(JSON.stringify(result) + '\n'); process.exitCode = result.valid ? 0 : 1; return;
  }
  const result = verifyPublicationPackage(path);
  if (!result.valid) { process.stdout.write(JSON.stringify(result) + '\n'); process.exitCode = 1; return; }
  if (command === 'summary') process.stdout.write(summarizePackage(result.package) + '\n');
  else process.stdout.write(JSON.stringify({ valid: true, packageSha256: result.packageSha256, fileSha256: result.fileSha256,
    status: result.package.status, candidateCount: result.candidateCount, knownCount: result.knownCount, unknownCount: result.unknownCount, conflictCount: result.conflictCount }) + '\n');
}
try { main(); } catch (error) { process.stderr.write('Publication preparation failed: ' + (error instanceof Error ? error.message : 'invalid input') + '\n'); process.exitCode = 1; }
