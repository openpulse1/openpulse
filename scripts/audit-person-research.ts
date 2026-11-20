#!/usr/bin/env tsx
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { auditPersonResearch } from '../lib/entities/person-research';
import { auditSubmittedPersonResearch } from '../lib/entities/person-research-adapter';

export function main(args = process.argv.slice(2)) {
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index], value = args[index + 1];
    if (!['--dir', '--targets', '--corpus', '--out'].includes(key) || options.has(key) || !value || value.startsWith('--')) {
      throw new Error('USAGE: audit-person-research --dir DIR --targets FILE [--out FILE]');
    }
    options.set(key, value);
  }
  if (!options.has('--dir') || options.has('--targets') === options.has('--corpus')) throw new Error('RESEARCH_INPUTS_REQUIRED');
  const report = options.has('--corpus') ? auditSubmittedPersonResearch(resolve(options.get('--dir')!), resolve(options.get('--corpus')!))
    : auditPersonResearch(resolve(options.get('--dir')!), resolve(options.get('--targets')!));
  if (options.has('--out')) writeFileSync(resolve(options.get('--out')!), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(report));
  return report;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(); } catch (error) { console.error(error instanceof Error ? error.message : 'RESEARCH_AUDIT_FAILED'); process.exitCode = 1; }
}
