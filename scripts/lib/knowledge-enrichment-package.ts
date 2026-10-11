import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { knowledgeEnrichmentSchema, type KnowledgeEnrichment } from '../../lib/knowledge/enrichment';
import { releaseHash } from './document-chunk-release';

/** Full independent verification runs before credentials load. Only selected units stay in memory. */
export async function loadKnowledgeEnrichment(packagePath: string, packageSha: string, releasePath: string,
  releaseSha: string, selectedUnits: string[]): Promise<Map<string, KnowledgeEnrichment[]>> {
  const raw = readFileSync(path.join(packagePath, 'manifest.json'));
  if (!/^[a-f0-9]{64}$/.test(packageSha) || releaseHash(raw) !== packageSha) throw new Error('ENRICHMENT_MANIFEST_HASH_MISMATCH');
  const manifest = JSON.parse(raw.toString('utf8'));
  if (manifest.release_sha256 !== releaseSha || manifest.status !== 'prepared_for_review') throw new Error('ENRICHMENT_PACKAGE_SCOPE');
  execFileSync('/usr/bin/python3', [path.join(process.cwd(), 'scripts/verify-knowledge-enrichment.py'), '--release', releasePath,
    '--release-sha256', releaseSha, '--package', packagePath, '--package-sha256', packageSha], { stdio: ['ignore', 'pipe', 'pipe'] });
  const wanted = new Set(selectedUnits);
  const units = new Map<string, KnowledgeEnrichment[]>();
  const hash = createHash('sha256');
  const stream = createReadStream(path.join(packagePath, 'proposals.jsonl'));
  stream.on('data', data => { hash.update(data); });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let count = 0;
  for await (const line of lines) {
    const row = JSON.parse(line); count++;
    if (wanted.has(row.unit_id)) {
      const e = knowledgeEnrichmentSchema.parse({ ...row, package_sha256: packageSha });
      const rows = units.get(e.unit_id) ?? [];
      rows.push(e); units.set(e.unit_id, rows);
    }
  }
  if (hash.digest('hex') !== manifest.proposal_sha256 || count !== manifest.metrics.chunks
    || selectedUnits.some(id => !units.has(id))) throw new Error('ENRICHMENT_PROPOSAL_HASH_OR_COVERAGE');
  return units;
}
