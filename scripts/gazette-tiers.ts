/**
 * Writes the relevance tier of every Government Gazette notice in a read-only snapshot
 * (scripts/snapshot-official-documents.sql). The chunk inventory admits only the political
 * and policy tiers and pins this file by its SHA-256.
 *   npx tsx scripts/gazette-tiers.ts <snapshot.json> <tiers.json>
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gazetteRelevance, type GazetteTier } from '../lib/official-documents/gazette-relevance';

export const GAZETTE_TIERS_VERSION = 'gazette_tiers_v1';
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

interface SnapshotDocument { source_key: string; native_id: string; title: string | null }

export function gazetteTiers(snapshotBytes: Buffer) {
  const snapshot = JSON.parse(snapshotBytes.toString('utf8')) as { read_only?: unknown; documents?: unknown };
  if (snapshot.read_only !== 'on' || !Array.isArray(snapshot.documents)) throw new Error('READ_ONLY_SNAPSHOT_REQUIRED');
  const documents = snapshot.documents as SnapshotDocument[];
  if (documents.some(item => item.source_key !== 'govza-notices')) throw new Error('DOCUMENT_SOURCE_SCOPE');
  if (new Set(documents.map(item => item.native_id)).size !== documents.length) throw new Error('DUPLICATE_NATIVE_ID');
  const counts: Record<GazetteTier, number> = { political: 0, policy: 0, routine: 0, unclassified: 0 };
  const tiers = documents.map(item => {
    if (typeof item.title !== 'string' || !item.title.trim()) throw new Error('GAZETTE_TITLE_MISSING');
    const { tier, rule } = gazetteRelevance(item.title);
    counts[tier] += 1;
    return { native_id: item.native_id, title_sha256: sha256(item.title), tier, rule };
  });
  return { version: GAZETTE_TIERS_VERSION, snapshot_sha256: sha256(snapshotBytes), counts, tiers };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output) throw new Error('USAGE: gazette-tiers <snapshot.json> <tiers.json>');
  const result = gazetteTiers(readFileSync(input));
  writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ output, sha256: sha256(readFileSync(output)), counts: result.counts }));
}
