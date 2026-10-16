import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256, type ReleaseManifest } from '@/lib/knowledge/source-date-publication';

/** Synthetic source bytes exercise archive integrity, not real publication facts. */
export function fixture(groups = 2, parts = 2) {
  const dir = mkdtempSync(join(tmpdir(), 'publication-v2-'));
  const ref = (path: string, raw: string) => { writeFileSync(join(dir, path), raw); return { path, sha256: sha256(raw) }; };
  const inventory = ref('inventory.json', JSON.stringify({ fixture: 'inventory' }));
  const register = ref('register.json', JSON.stringify({ fixture: 'register' }));
  const docs: ReleaseManifest['documents'] = [];
  for (let group = 0; group < groups; group++) {
    const source = { ...ref('document-' + group + '.pdf', '%PDF-1.4\nSynthetic document ' + group), pages: 2 };
    for (let part = 0; part < parts; part++) docs.push({ source_id: 'SRC-' + group + '-part-' + part, identity: 'SRC-' + group,
      title: 'Synthetic report ' + group, publisher: 'Test issuer', source_url: 'https://government.fixture.test/2024-03/report-' + group + '.pdf',
      publication_date: '2022-04-29', document_class: 'report', source,
      chunks: ref('chunks-' + group + '-' + part + '.json', JSON.stringify({ chunks: [{ text: 'A synthetic source row.' }] })), chunk_count: 1, format: 'legacy_json' });
  }
  const manifest: ReleaseManifest = { schema_version: 'document_chunk_release_v1', inventory, register, artifacts: {}, documents: docs,
    registered_source_ids: docs.map(doc => doc.identity).filter((id, i, ids) => ids.indexOf(id) === i),
    source_count: groups, chunk_count: docs.length };
  const path = join(dir, 'release.json');
  const save = () => writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n'); save();
  const rehash = (path: string) => sha256(readFileSync(join(dir, path)));
  return { dir, path, manifest, save, rehash };
}
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value).sort(([a], [b]) => a.localeCompare(b, 'en')).map(([key, value]) => JSON.stringify(key) + ':' + canonical(value)).join(',') + '}';
  return JSON.stringify(value);
};
/** An attacker can recompute both hashes; verification must still bind the original evidence. */
export function rehashPacket(path: string, edit: (value: Record<string, unknown>) => void) {
  const value = JSON.parse(readFileSync(path, 'utf8')); edit(value);
  const body = { ...value }; delete body.prepared_at; delete body.package_sha256;
  value.package_sha256 = sha256(canonical(body));
  const raw = JSON.stringify(value, null, 2) + '\n'; writeFileSync(path, raw); writeFileSync(path + '.sha256', sha256(raw) + '\n');
}
