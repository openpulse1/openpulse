#!/usr/bin/env tsx
import { readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { discoverPeopleForResearch } from '../lib/entities/person-discovery';

export function main(args = process.argv.slice(2)) {
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index], value = args[index + 1];
    if (!['--file', '--out', '--limit'].includes(key) || options.has(key) || !value || value.startsWith('--')) throw new Error('INVALID_DISCOVERY_OPTION');
    options.set(key, value);
  }
  if (!options.has('--file') || !options.has('--out')) throw new Error('USAGE: discover-person-candidates --file INPUT --out DIRECTORY [--limit 50]');
  const path = resolve(options.get('--file')!);
  if (statSync(path).size > 64_000_000) throw new Error('DISCOVERY_EXPORT_TOO_LARGE');
  const report = discoverPeopleForResearch(JSON.parse(readFileSync(path, 'utf8')), Number(options.get('--limit') ?? 50));
  const output = resolve(options.get('--out')!);
  mkdirSync(output, { recursive: false });
  writeFileSync(join(output, 'queue.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  writeFileSync(join(output, 'targets.json'), JSON.stringify(report.cohort, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ directory: output, articles: report.corpusArticles, selected: report.candidateCount,
    missingCandidates: report.missingCandidates, existingCandidateNames: report.existingCandidateNames, productionWrites: 0, providerCalls: 0 }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(); } catch (error) { console.error(error instanceof Error ? error.message : 'PERSON_DISCOVERY_FAILED'); process.exitCode = 1; }
}
