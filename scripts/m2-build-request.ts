#!/usr/bin/env tsx
/**
 * Builds the exact Milestone 2 database request for one target database, offline.
 * It follows the founder-closeout replay in __tests__/m2-publication-db.test.ts: only rows
 * that pass validation are admitted, the target's census must equal the package's expected
 * census, and the single admitted matter binds to a held knowledge chunk of the target.
 *
 *   tsx scripts/m2-build-request.ts --dir <replay dir> --census <target census json>
 *     --matter-chunk <uuid> --matter-text-sha <sha256 of entity_held_source_text>
 *     --parliament <8 Dec parliament.html> --out <new directory>
 *
 * Writes request.json (publish_entity_publication argument), approval.json (the three hashes
 * for entity_m2_publication_approvals), register.json (store_entity_register arguments) and
 * summary.json. Never connects to a database.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { normalizeEntityName } from '../lib/ai/entity-name-matcher';
import { PARLIAMENT_MEMBERS_URL, parseParliamentMembers } from '../lib/entities/connectors/parliament';
import { authorityKey, sha256, stableJson } from '../lib/entities/discovery';
import { M2_PUBLICATION_VERSION, m2PayloadSchema, m2ValidationEvidence } from '../lib/entities/m2-publication-contract';
import { m2ClaimHash, validateM2Publication } from '../lib/entities/m2-publication-validator';

const KEYS = ['dir', 'census', 'matter-chunk', 'matter-text-sha', 'parliament', 'out'] as const;

function options(argv: string[]) {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.slice(2), value = argv[i + 1];
    if (!argv[i]?.startsWith('--') || !KEYS.includes(key as typeof KEYS[number]) || args.has(key!) || !value) throw new Error('INVALID_CLI_OPTION');
    args.set(key!, value);
  }
  for (const key of KEYS) if (!args.has(key)) throw new Error('REQUIRED_OPTION:' + key);
  if (!/^[0-9a-f-]{36}$/.test(args.get('matter-chunk')!) || !/^[0-9a-f]{64}$/.test(args.get('matter-text-sha')!)) throw new Error('INVALID_MATTER_SOURCE');
  if (!isAbsolute(args.get('out')!)) throw new Error('ABSOLUTE_OUT_REQUIRED');
  return args;
}

export function main(argv = process.argv.slice(2)) {
  const args = options(argv);
  const dir = resolve(args.get('dir')!);
  const parent = JSON.parse(readFileSync(join(dir, 'admission-package.json'), 'utf8'));
  const evidence = m2ValidationEvidence.parse(JSON.parse(readFileSync(join(dir, 'trusted-evidence.json'), 'utf8')));
  const target = JSON.parse(readFileSync(resolve(args.get('census')!), 'utf8'));
  if (stableJson(target) !== stableJson(evidence.canonical)) throw new Error('M2_TARGET_CENSUS_MISMATCH');

  const checkedAt = new Date().toISOString();
  const validation = validateM2Publication(parent, { expectedPackageSha256: parent.packageSha256, checkedAt, evidence });
  const payload = m2PayloadSchema.parse(parent.payload);
  const rows = validation.rows.filter(row => row.verdict === 'pass').map(row => payload.rows[row.index - 1]);
  const matters = rows.filter(row => row.kind === 'matter_candidate');
  if (matters.length > 1) throw new Error('M2_ONE_MATTER_EXPECTED');
  const matterSources = Object.fromEntries(matters.map(matter => [m2ClaimHash(matter), {
    captureSha256: matter.source.captureSha256, source_identity: 'knowledge_chunks',
    source_record_id: args.get('matter-chunk'), source_sha256: args.get('matter-text-sha'), participants: [] }]));

  const expected_canonical_json = stableJson(evidence.canonical);
  const package_json = stableJson({ version: M2_PUBLICATION_VERSION, canonicalSnapshotSha256: sha256(expected_canonical_json), rows });
  const evidence_json = stableJson({ validation: evidence, matterSources });
  const packageSha256 = sha256(package_json);
  const manifest = { version: M2_PUBLICATION_VERSION, packageSha256, evidenceSha256: sha256(evidence_json),
    parentPackageSha256: parent.packageSha256 };
  const check = validateM2Publication({ packageSha256, payload: JSON.parse(package_json) },
    { expectedPackageSha256: packageSha256, checkedAt, evidence });
  if (check.verdict !== 'pass' || check.refused !== 0 || check.passed !== rows.length) throw new Error('M2_SUBSET_NOT_CLEAN');

  // The roster bindings name the captured Parliament directory version; register that exact capture.
  const capture = evidence.captures.find(c => c.url === PARLIAMENT_MEMBERS_URL && c.captureSha256 === sha256(readFileSync(resolve(args.get('parliament')!), 'utf8')));
  if (!capture) throw new Error('M2_PARLIAMENT_CAPTURE_NOT_IN_EVIDENCE');
  const collection = parseParliamentMembers(readFileSync(resolve(args.get('parliament')!), 'utf8'), capture.capturedAt);
  const names = collection.snapshot.records.map(r => ({ identityKey: authorityKey(collection.snapshot.registerId, r.authorityId),
    recordId: r.recordId, normalizedName: normalizeEntityName(r.name) }));

  const out = args.get('out')!;
  mkdirSync(out, { recursive: false, mode: 0o700 });
  const write = (name: string, value: unknown) => writeFileSync(join(out, name), JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
  write('request.json', { manifest, package_json, evidence_json, expected_canonical_json });
  write('approval.json', manifest);
  write('register.json', { collection, names });
  const byKind: Record<string, number> = {};
  for (const row of rows) byKind[row.kind] = (byKind[row.kind] ?? 0) + 1;
  const summary = { checkedAt, parentPackageSha256: parent.packageSha256, packageSha256, evidenceSha256: manifest.evidenceSha256,
    passed: rows.length, refused: validation.refused, byKind, parliamentCapturedAt: capture.capturedAt,
    parliamentRecords: collection.snapshot.records.length, matterChunk: args.get('matter-chunk') };
  write('summary.json', summary);
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(); } catch (error) { console.error(error instanceof Error ? error.message : 'M2_BUILD_FAILED'); process.exitCode = 1; }
}
