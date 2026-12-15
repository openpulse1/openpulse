#!/usr/bin/env tsx
/**
 * Builds the Police office follow-up request offline, admitting only rows that pass.
 *
 *   tsx scripts/m2-build-police-request.ts --bind <bind replay-verified dir>
 *     --parent-request <published request.json> --captures <captures.json>
 *     --census <target census json> --out <new directory>
 *
 * Writes request.json, approval.json and summary.json for scripts/entities/m2-publish.sh.
 * Never connects to a database or the network.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { m2PayloadSchema, m2ValidationEvidence } from '../lib/entities/m2-publication-contract';
import { prepareM2PoliceFacts } from './prepare-m2-police-facts';

const KEYS = ['bind', 'parent-request', 'captures', 'census', 'out'] as const;

export function main(argv = process.argv.slice(2)) {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.slice(2), value = argv[i + 1];
    if (!argv[i]?.startsWith('--') || !KEYS.includes(key as typeof KEYS[number]) || args.has(key!) || !value) throw new Error('INVALID_CLI_OPTION');
    args.set(key!, value);
  }
  for (const key of KEYS) if (!args.has(key)) throw new Error('REQUIRED_OPTION:' + key);
  const out = args.get('out')!;
  if (!isAbsolute(out)) throw new Error('ABSOLUTE_OUT_REQUIRED');
  const read = (path: string) => JSON.parse(readFileSync(resolve(path), 'utf8'));
  const bind = resolve(args.get('bind')!);
  const admission = m2PayloadSchema.parse(read(join(bind, 'admission-package.json')).payload);
  const parentEvidence = m2ValidationEvidence.parse(read(join(bind, 'trusted-evidence.json')));
  const parentBatch = m2PayloadSchema.parse(JSON.parse(read(args.get('parent-request')!).package_json));
  const checkedAt = new Date().toISOString();
  const result = prepareM2PoliceFacts({ admission, parentBatch, parentEvidence, canonical: read(args.get('census')!),
    captures: read(args.get('captures')!), checkedAt, passingOnly: true });
  if (!result.request) throw new Error('M2_POLICE_NO_PUBLISHABLE_ROWS');
  mkdirSync(out, { recursive: false, mode: 0o700 });
  const write = (name: string, value: unknown) => writeFileSync(join(out, name), JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
  write('request.json', result.request);
  write('approval.json', result.request.manifest);
  const summary = { checkedAt, parentPackageSha256: result.request.manifest.parentPackageSha256, packageSha256: result.packageSha256,
    evidenceSha256: result.request.manifest.evidenceSha256, passed: result.audit.passed, refused: result.audit.refused,
    rows: result.payload.rows.map(row => row.kind === 'office_fact'
      ? { kind: row.kind, person: row.data.personName, office: row.data.office, status: row.data.status, source: row.source.url } : { kind: row.kind }) };
  write('summary.json', summary);
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(); } catch (error) { console.error(error instanceof Error ? error.message : 'M2_POLICE_BUILD_FAILED'); process.exitCode = 1; }
}
