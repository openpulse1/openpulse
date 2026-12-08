#!/usr/bin/env tsx
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { m2Digest } from '../lib/entities/m2-publication-contract';
import { validateM2Publication } from '../lib/entities/m2-publication-validator';

function readJson(path: string, expectedFileSha256?: string): unknown {
  const info = lstatSync(path);
  if (!isAbsolute(path) || !info.isFile() || info.size > 8_000_000) throw new Error('INVALID_M2_INPUT_FILE');
  const bytes = readFileSync(path);
  if (expectedFileSha256 && createHash('sha256').update(bytes).digest('hex') !== expectedFileSha256) throw new Error('EVIDENCE_FILE_HASH_MISMATCH');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

export function main(args: string[]) {
  const [packagePath, expectedPackageSha256, checkedAt, outputPath, evidencePath, evidenceSha256, ...rest] = args;
  if (!packagePath || !m2Digest.safeParse(expectedPackageSha256).success || !checkedAt || !outputPath
    || !isAbsolute(outputPath) || Boolean(evidencePath) !== Boolean(evidenceSha256)
    || (evidencePath && !m2Digest.safeParse(evidenceSha256).success) || rest.length) {
    throw new Error('USE_M2_PACKAGE_HASH_CHECKED_AT_OUTPUT_AND_OPTIONAL_EVIDENCE_PATH_AND_HASH');
  }
  const evidence = evidencePath ? readJson(evidencePath, evidenceSha256) : undefined;
  const audit = validateM2Publication(readJson(packagePath), { expectedPackageSha256, checkedAt, evidence });
  const { rows, ...summary } = audit;
  writeFileSync(outputPath, JSON.stringify({ ...summary, rows }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify(summary));
  return audit.verdict === 'pass' ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    const code = error instanceof Error && /^[A-Z][A-Z0-9_]+$/u.test(error.message)
      ? error.message : 'M2_VALIDATION_FAILED';
    console.error(code);
    process.exitCode = 1;
  }
}
