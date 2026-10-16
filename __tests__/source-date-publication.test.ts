import { afterEach, expect, it } from 'vitest';
import { readFileSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildPublicationPackage, preparePublicationPackage, summarizePackage, validateReleaseManifest, verifyPublicationPackage } from '@/lib/knowledge/source-date-publication';
import { fixture, rehashPacket } from './fixtures/publication-v2/harness';

const dirs: string[] = [];
const corpus = (groups = 2, parts = 2) => { const f = fixture(groups, parts); dirs.push(f.dir); return f; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it('validates actual source and chunk files even when artifacts is empty', () => {
  const f = corpus(); expect(validateReleaseManifest(f.path).valid).toBe(true);
  f.manifest.documents[0].source.sha256 = 'a'.repeat(64); f.save();
  expect(validateReleaseManifest(f.path).valid).toBe(false);
});
it('rejects a missing original reference despite an unrelated valid artifact', () => {
  const f = corpus(); f.manifest.artifacts.other = f.manifest.inventory;
  f.manifest.documents[0].source.path = 'missing.pdf'; f.save();
  expect(validateReleaseManifest(f.path).valid).toBe(false);
});
it('uses a frozen matching archive when an acquisition path has disappeared', () => {
  const f = corpus(1, 1); const doc = f.manifest.documents[0]; const original = doc.source.path;
  writeFileSync(join(f.dir, 'retained.pdf'), readFileSync(join(f.dir, original))); unlinkSync(join(f.dir, original));
  f.manifest.artifacts[original] = { path: 'retained.pdf', sha256: doc.source.sha256 }; f.save();
  expect(validateReleaseManifest(f.path).valid).toBe(true);
  writeFileSync(join(f.dir, 'retained.pdf'), 'changed retained source');
  expect(validateReleaseManifest(f.path).valid).toBe(false);
});
it('rejects changed source bytes and never bypasses validation during build', () => {
  const f = corpus(); writeFileSync(join(f.dir, f.manifest.documents[0].source.path), 'changed');
  expect(() => buildPublicationPackage({ manifestPath: f.path })).toThrow('HASH_MISMATCH');
});
it('checks reference hashes against their archived copy descriptors', () => {
  const f = corpus(); const doc = f.manifest.documents[0];
  f.manifest.artifacts[doc.source.path] = { ...doc.source, sha256: 'a'.repeat(64) }; f.save();
  expect(validateReleaseManifest(f.path).valid).toBe(false);
});
it('checks actual chunk counts, including streamed JSONL records', () => {
  const f = corpus(1, 1); const d = f.manifest.documents[0]; const path = join(f.dir, d.chunks.path);
  writeFileSync(path, '{"text":"one"}\n{"text":"two"}\n'); d.chunks.sha256 = f.rehash(d.chunks.path);
  d.format = 'document_record_chunks_v1'; d.chunk_count = 2; f.manifest.chunk_count = 2; f.save();
  expect(validateReleaseManifest(f.path).valid).toBe(true);
  d.chunk_count = 1; f.manifest.chunk_count = 1; f.save();
  expect(validateReleaseManifest(f.path).errors.join('')).toContain('CHUNK_COUNT_MISMATCH');
});
it('rejects malformed JSONL records and final symlinks', () => {
  const f = corpus(1, 1); const d = f.manifest.documents[0];
  writeFileSync(join(f.dir, d.chunks.path), '123'); d.format = 'document_record_chunks_v1'; d.chunks.sha256 = f.rehash(d.chunks.path); f.save();
  expect(validateReleaseManifest(f.path).valid).toBe(false);
  const source = join(f.dir, d.source.path); unlinkSync(source); symlinkSync(join(f.dir, 'inventory.json'), source);
  expect(validateReleaseManifest(f.path).valid).toBe(false);
});
it('rejects invalid UTF-8 and files over the declared processing bound', () => {
  const f = corpus(); writeFileSync(f.path, Buffer.from([0xff])); expect(validateReleaseManifest(f.path).valid).toBe(false);
  writeFileSync(f.path, ''); truncateSync(f.path, 16_000_001); expect(validateReleaseManifest(f.path).valid).toBe(false);
});
it('reconciles manifest totals and duplicate IDs', () => {
  const f = corpus(); f.manifest.chunk_count++; f.save(); expect(validateReleaseManifest(f.path).valid).toBe(false);
  f.manifest.chunk_count--; f.manifest.documents[1].source_id = f.manifest.documents[0].source_id; f.save();
  expect(validateReleaseManifest(f.path).valid).toBe(false);
});
it('groups complete versions and preserves both parent and split IDs', () => {
  const f = corpus(); const p = buildPublicationPackage({ manifestPath: f.path }).package;
  expect(p.candidate_count).toBe(2); expect(p.processed_document_count).toBe(4); expect(p.omitted_source_ids).toEqual([]);
  expect(p.candidates[0].associated_source_ids).toHaveLength(2); expect(p.candidates[0].associated_identities).toEqual(['SRC-0']);
  expect(p.candidates[0].original_manifest_entries).toHaveLength(2); expect(p.candidates[0].clientVisible).toBe(false);
});
it('records a genuinely absent parent separately', () => {
  const f = corpus(); f.manifest.registered_source_ids.push('ABSENT'); f.save();
  expect(buildPublicationPackage({ manifestPath: f.path }).package.omitted_source_ids).toEqual(['ABSENT']);
});
it('preserves class counts for names that are also JavaScript object properties', () => {
  const f = corpus(1, 1); f.manifest.documents[0].document_class = '__proto__'; f.save();
  const p = buildPublicationPackage({ manifestPath: f.path }).package;
  expect(Object.hasOwn(p.coverage_by_class, '__proto__')).toBe(true);
  expect(p.coverage_by_class['__proto__']).toEqual({ total: 1, known: 0, unknown: 1, conflict: 0 });
});
it.each(['2022-04-29', '2022-04', '2022', '2999-01-01'])('does not upgrade stored metadata %s into verified publication', value => {
  const f = corpus(1, 1); f.manifest.documents[0].publication_date = value; f.save();
  const c = buildPublicationPackage({ manifestPath: f.path }).package.candidates[0];
  expect(c.publication_date_state).toBe('unknown'); expect(c.publication_date).toBeNull();
  expect(c.all_evidence.find(e => e.date_kind === 'stored_publication_date')?.date_value).toBe(value);
});
it('uses the manifest byte hash for metadata and keeps upload months without an invented day', () => {
  const f = corpus(1, 1); const p = buildPublicationPackage({ manifestPath: f.path }).package;
  const meta = p.candidates[0].all_evidence.find(e => e.date_kind === 'stored_publication_date')!;
  expect(meta.hash_basis).toBe('release_manifest'); expect(meta.source_sha256).toBe(p.manifest_sha256); expect(meta.source_url).toBeNull();
  expect(p.candidates[0].all_evidence.find(e => e.date_kind === 'upload_path_date')?.date_value).toBe('2024-03');
});
it('detects conflicting dates across all parts and respects compatible precision', () => {
  const f = corpus(1, 2); f.manifest.documents[1].publication_date = '2022'; f.save();
  expect(buildPublicationPackage({ manifestPath: f.path }).package.conflict_count).toBe(0);
  f.manifest.documents[1].publication_date = '2023'; f.save();
  const p = buildPublicationPackage({ manifestPath: f.path }).package;
  expect(p.conflict_count).toBe(1); expect(p.candidates[0].resolved_from).toBeNull(); expect(p.conflict_source_ids).toHaveLength(2);
});
it('keeps changed versions separate and rejects conflicting page metadata', () => {
  const f = corpus(); f.manifest.documents[2].source_url = f.manifest.documents[0].source_url;
  f.manifest.documents[3].source_url = f.manifest.documents[0].source_url; f.save();
  expect(buildPublicationPackage({ manifestPath: f.path }).package.candidate_count).toBe(2);
  f.manifest.documents[1].source = { ...f.manifest.documents[1].source, pages: 3 }; f.save();
  expect(() => buildPublicationPackage({ manifestPath: f.path })).toThrow('SOURCE_PAGE_CONFLICT');
});
it('verifies receipts against actual bytes and retains collection as a separate clock', () => {
  const f = corpus(1, 1); const receipt = { path: 'receipt.json', sha256: '' };
  writeFileSync(join(f.dir, receipt.path), JSON.stringify({ retrievedAt: '2024-02-01T10:30:00Z' })); receipt.sha256 = f.rehash(receipt.path);
  f.manifest.documents[0].metadata = { source_url_evidence: receipt }; f.save();
  const c = buildPublicationPackage({ manifestPath: f.path }).package.candidates[0];
  expect(c.all_evidence.find(e => e.date_kind === 'collection_date')?.source_sha256).toBe(receipt.sha256); expect(c.publication_date_state).toBe('unknown');
  writeFileSync(join(f.dir, receipt.path), '{"retrievedAt":"2020-01-01T00:00:00Z"}');
  expect(() => buildPublicationPackage({ manifestPath: f.path })).toThrow('HASH_MISMATCH');
});
it('makes semantic hashes deterministic while preserving a capture timestamp', () => {
  const f = corpus(); const a = buildPublicationPackage({ manifestPath: f.path }).package; const b = buildPublicationPackage({ manifestPath: f.path }).package;
  expect(a.package_sha256).toBe(b.package_sha256); expect(a.prepared_at).toMatch(/^\d{4}-/);
});
it('verifies a package by rebuilding its source evidence and refuses overwriting output', () => {
  const f = corpus(); const outputPath = join(f.dir, 'package.json'); preparePublicationPackage({ manifestPath: f.path, outputPath });
  expect(verifyPublicationPackage(outputPath).valid).toBe(true);
  const value = JSON.parse(readFileSync(outputPath, 'utf8'));
  expect(value.retained_manifest).toBe(readFileSync(f.path, 'utf8'));
  expect(value.retained_publication_register.release.raw).toContain('The report is available on the Presidency website.');
  expect(() => preparePublicationPackage({ manifestPath: f.path, outputPath })).toThrow('OUTPUT_EXISTS');
});
it('rejects a fabricated date even after both hashes are recomputed', () => {
  const f = corpus(); const path = join(f.dir, 'package.json'); preparePublicationPackage({ manifestPath: f.path, outputPath: path });
  rehashPacket(path, raw => {
    const p = raw as unknown as ReturnType<typeof buildPublicationPackage>['package'];
    p.candidates[0].publication_date = '2099-01-01'; p.candidates[0].publication_date_state = 'known'; p.candidates[0].date_precision = 'day';
    p.resolved_count = 1; p.unresolved_count--;
  });
  expect(verifyPublicationPackage(path).errors.join('')).toContain('SOURCE_DERIVED_PACKAGE_MISMATCH');
});
it('rejects self-consistently edited associations and counts', () => {
  const f = corpus(); const path = join(f.dir, 'package.json'); preparePublicationPackage({ manifestPath: f.path, outputPath: path });
  rehashPacket(path, raw => { raw.omitted_source_ids = []; raw.document_count = 999; });
  expect(verifyPublicationPackage(path).valid).toBe(false);
});
it('refuses missing sidecars, source drift and manifest drift during verify', () => {
  const f = corpus(); const path = join(f.dir, 'package.json'); preparePublicationPackage({ manifestPath: f.path, outputPath: path });
  const sidecar = readFileSync(path + '.sha256'); unlinkSync(path + '.sha256'); expect(verifyPublicationPackage(path).valid).toBe(false);
  writeFileSync(path + '.sha256', sidecar); writeFileSync(join(f.dir, f.manifest.documents[0].source.path), 'changed');
  expect(verifyPublicationPackage(path).valid).toBe(false);
});
it('creates actual checkpoints, resumes complete groups and matches uninterrupted output', () => {
  const f = corpus(); const checkpointDir = join(f.dir, 'checkpoints');
  const first = buildPublicationPackage({ manifestPath: f.path, checkpointDir, maxDocuments: 1 });
  expect(first.package.status).toBe('partial'); expect(first.package.processed_document_count).toBe(2);
  expect(readFileSync(join(checkpointDir, 'publication-checkpoint-000000.json'), 'utf8')).toContain('publication-checkpoint-v2');
  const next = buildPublicationPackage({ manifestPath: f.path, checkpointDir }); const full = buildPublicationPackage({ manifestPath: f.path });
  expect(next.resumedGroups).toBe(1); expect(next.package.status).toBe('complete'); expect(next.package.package_sha256).toBe(full.package.package_sha256);
});
it('rejects altered checkpoints and a changed manifest rather than silently starting over', () => {
  const f = corpus(); const checkpointDir = join(f.dir, 'checkpoints'); buildPublicationPackage({ manifestPath: f.path, checkpointDir, maxDocuments: 1 });
  const path = join(checkpointDir, 'publication-checkpoint-000000.json'); const original = readFileSync(path);
  writeFileSync(path, '{}'); expect(() => buildPublicationPackage({ manifestPath: f.path, checkpointDir })).toThrow('CHECKPOINT_INPUT_OR_PROOF_CHANGED');
  writeFileSync(path, original); f.manifest.documents[0].title = 'changed title'; f.save();
  expect(() => buildPublicationPackage({ manifestPath: f.path, checkpointDir })).toThrow('CHECKPOINT_INPUT_OR_PROOF_CHANGED');
});
it.each([0, -1, 1.5, NaN, 1001])('refuses invalid processing limit %s', maxDocuments => {
  const f = corpus(); expect(() => buildPublicationPackage({ manifestPath: f.path, maxDocuments })).toThrow('INVALID_LIMIT');
});
it('summarises partial versus complete evidence honestly', () => {
  const f = corpus(); const p = buildPublicationPackage({ manifestPath: f.path, maxDocuments: 1 }).package;
  expect(summarizePackage(p)).toContain('partial'); expect(summarizePackage(p)).toContain('Known from retained release proof: 0');
});
