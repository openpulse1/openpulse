import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, linkSync, mkdirSync, openSync, readSync, readdirSync, statSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { lookupReviewedSourceDate } from './source-date-register';
import { validSourceDay } from './source-date-evidence';
import retainedPublicationRegister from './source-date-register.json';

export const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const text = z.string().min(1).max(4000);
const ref = z.object({ path: text, sha256: digest }).passthrough();
const docSchema = z.object({ source_id: text, identity: text, title: text, publisher: z.string().max(1000),
  source_url: z.string().max(4000), publication_date: z.string().max(100).nullable(), document_class: text,
  source: ref.extend({ pages: z.number().int().positive().max(100_000) }), chunks: ref,
  chunk_count: z.number().int().positive().max(500_000),
  format: z.enum(['legacy_json', 'document_record_chunks_v1']),
  metadata: z.object({ source_url_evidence: ref.nullable().optional() }).passthrough().optional(),
}).passthrough();
const manifestSchema = z.object({ schema_version: text, inventory: ref, register: ref,
  artifacts: z.record(z.string().min(1), ref).refine(value => Object.keys(value).length <= 2000),
  documents: z.array(docSchema).min(1).max(1000), registered_source_ids: z.array(text).max(2000),
  source_count: z.number().int().positive(), chunk_count: z.number().int().positive(),
}).passthrough();
export type ReleaseManifest = z.infer<typeof manifestSchema>;
export type ReleaseManifestEntry = z.infer<typeof docSchema>;
const stable = (value: unknown): string => {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.entries(value).sort(([a], [b]) => a.localeCompare(b, 'en'))
      .map(([key, item]) => JSON.stringify(key) + ':' + stable(item)).join(',') + '}';
  }
  const result = JSON.stringify(value);
  if (result === undefined) { throw new Error('NON_JSON_VALUE'); }
  return result;
};
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const implementationFiles = ['lib/knowledge/source-date-publication.ts', 'scripts/prepare-source-date-publication.ts',
  'lib/knowledge/source-date-register.ts', 'lib/knowledge/source-date-register.json', 'lib/knowledge/source-date-evidence.ts', 'lib/knowledge/provenance.ts'];
const implementationHash = () => sha256(stable(implementationFiles.map(path => ({ path, sha256: inspectFile(resolve(root, path)).sha256 }))));
const fileStamp = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':');
function checkJsonLine(line: string) {
  const value: unknown = JSON.parse(line);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('PUBLICATION_CHUNK_RECORD_REQUIRED');
}

/** Stream large retained artifacts; reject special files, final symlinks and changes during the read. */
function inspectFile(path: string, keepText = false, jsonLines = false) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > (keepText ? 16_000_000 : 512_000_000)) throw new Error('PUBLICATION_INPUT_SIZE_OR_TYPE');
    const hash = createHash('sha256'); const bytes = Buffer.alloc(1_048_576); const decoder = new TextDecoder('utf-8', { fatal: true });
    let raw = ''; let pending = ''; let lines = 0; let read: number; let total = 0;
    do {
      read = readSync(fd, bytes, 0, bytes.length, null); total += read;
      if (total > (keepText ? 16_000_000 : 512_000_000)) throw new Error('PUBLICATION_INPUT_GREW');
      if (read) {
        const part = bytes.subarray(0, read); hash.update(part);
        if (keepText) raw += decoder.decode(part, { stream: true });
        if (jsonLines) {
          pending += decoder.decode(part, { stream: true });
          const rows = pending.split('\n'); pending = rows.pop()!;
          for (const row of rows) if (row.trim()) { checkJsonLine(row); lines++; }
          if (pending.length > 16_000_000 || lines > 500_000) throw new Error('PUBLICATION_CHUNK_INPUT_SIZE');
        }
      }
    } while (read);
    if (keepText) raw += decoder.decode();
    if (jsonLines) { pending += decoder.decode(); if (pending.trim()) { checkJsonLine(pending); lines++; } }
    if (fileStamp(before) !== fileStamp(fstatSync(fd))) throw new Error('PUBLICATION_INPUT_CHANGED_DURING_READ');
    return { sha256: hash.digest('hex'), raw, lines, stamp: fileStamp(before), bytes: total };
  } finally { closeSync(fd); }
}

function loadValidatedManifest(manifestPath: string) {
  const path = resolve(manifestPath); const input = inspectFile(path, true);
  const manifest = manifestSchema.parse(JSON.parse(input.raw)); const base = dirname(path);
  if (new Set(manifest.documents.map(d => d.source_id)).size !== manifest.documents.length
    || new Set(manifest.registered_source_ids).size !== manifest.registered_source_ids.length
    || new Set(manifest.documents.map(d => d.identity)).size !== manifest.source_count
    || manifest.documents.reduce((n, d) => n + d.chunk_count, 0) !== manifest.chunk_count) throw new Error('PUBLICATION_MANIFEST_COUNTS');
  const checked = new Map<string, ReturnType<typeof inspectFile>>([[path, input]]);
  const check = (r: z.infer<typeof ref>, archivedReference = true) => {
    // Frozen artifact copies remain authoritative when an original acquisition path was temporary.
    const archived = archivedReference ? manifest.artifacts[r.path] : undefined;
    if (archived && archived.sha256 !== r.sha256) throw new Error('PUBLICATION_REFERENCE_HASH_CONFLICT');
    const target = resolve(base, archived?.path ?? r.path);
    let file = checked.get(target);
    if (!file) { file = inspectFile(target); checked.set(target, file); }
    if (file.sha256 !== r.sha256) throw new Error('PUBLICATION_ARTIFACT_HASH_MISMATCH: ' + target);
    return { target, file };
  };
  check(manifest.inventory); check(manifest.register);
  for (const artifact of Object.values(manifest.artifacts)) check(artifact, false);
  for (const doc of manifest.documents) {
    for (const r of [doc.source, doc.chunks]) {
      check(r);
    }
    const chunkPath = check(doc.chunks).target;
    const chunks = inspectFile(chunkPath, doc.format === 'legacy_json', doc.format === 'document_record_chunks_v1');
    if (chunks.sha256 !== doc.chunks.sha256) throw new Error('PUBLICATION_CHUNK_HASH_CHANGED');
    const data: unknown = doc.format === 'legacy_json' ? JSON.parse(chunks.raw) : null;
    const array = Array.isArray(data) ? data : z.object({ chunks: z.array(z.unknown()) }).nullable().parse(data)?.chunks;
    if ((doc.format === 'legacy_json' ? array?.length : chunks.lines) !== doc.chunk_count) throw new Error('PUBLICATION_CHUNK_COUNT_MISMATCH: ' + doc.source_id);
    if (doc.metadata?.source_url_evidence) check(doc.metadata.source_url_evidence);
  }
  return { path, manifest, raw: input.raw, manifestSha256: input.sha256, checked, check };
}
export function validateReleaseManifest(manifestPath: string) {
  try { const input = loadValidatedManifest(manifestPath);
    return { valid: true, manifestPath: input.path, manifestSha256: input.manifestSha256, artifactsChecked: input.checked.size - 1, errors: [] as string[] };
  } catch (error) { return { valid: false, manifestPath: resolve(manifestPath), manifestSha256: null, artifactsChecked: 0,
    errors: [error instanceof Error ? error.message : 'INVALID_PUBLICATION_MANIFEST'] }; }
}

export interface PublicationEvidenceItem {
  evidence_index: number; source_url: string | null; source_sha256: string;
  hash_basis: 'release_manifest' | 'release_capture' | 'url' | 'collection_receipt';
  source_text: string; date_value: string; date_kind: 'publication_date' | 'stored_publication_date' | 'upload_path_date' | 'collection_date';
  date_precision: 'day' | 'month' | 'year'; physical_page: null; physical_page_end: null; metadata_field: string;
}
export interface PublicationCandidate {
  version: 'publication-candidate-v2'; state: 'internal_candidate'; clientVisible: false;
  source_id: string; source_url: string; source_sha256: string; source_pages: number; title: string; publisher: string; document_class: string;
  original_manifest_entries: ReleaseManifestEntry[]; associated_source_ids: string[]; associated_identities: string[];
  associated_chunk_files: Array<{ path: string; sha256: string; chunk_count: number }>;
  publication_date: string | null; publication_date_state: 'known' | 'unknown' | 'conflict'; date_precision: 'day' | null;
  resolved_from: PublicationEvidenceItem | null; all_evidence: PublicationEvidenceItem[];
  conflicts: Array<{ item_a: number; item_b: number; detail: string }>; warnings: string[];
}
function precision(value: string): PublicationEvidenceItem['date_precision'] | null {
  if (validSourceDay(value)) return 'day';
  if (/^\d{4}-(?:0[1-9]|1[0-2])$/.test(value)) return 'month';
  return /^\d{4}$/.test(value) ? 'year' : null;
}
function buildCandidate(entries: ReleaseManifestEntry[], input: ReturnType<typeof loadValidatedManifest>): PublicationCandidate {
  const first = entries[0]; const evidence: PublicationEvidenceItem[] = []; const warnings: string[] = [];
  const add = (item: Omit<PublicationEvidenceItem, 'evidence_index' | 'physical_page' | 'physical_page_end'>) =>
    evidence.push({ ...item, evidence_index: evidence.length, physical_page: null, physical_page_end: null });
  for (const entry of entries) {
    const value = entry.publication_date?.trim(); const p = value ? precision(value) : null;
    if (value && p) add({ source_url: null, source_sha256: input.manifestSha256, hash_basis: 'release_manifest', source_text: value,
      date_value: value, date_kind: 'stored_publication_date', date_precision: p,
      metadata_field: '/documents/' + input.manifest.documents.indexOf(entry) + '/publication_date' });
    if (value && !p) warnings.push('Invalid stored publication metadata for ' + entry.source_id);
    const receipt = entry.metadata?.source_url_evidence;
    if (receipt) {
      const raw = inspectFile(input.check(receipt).target, true); const collected = z.object({ retrievedAt: z.iso.datetime({ offset: true }) }).passthrough().safeParse(JSON.parse(raw.raw));
      if (collected.success) add({ source_url: null, source_sha256: raw.sha256, hash_basis: 'collection_receipt', source_text: collected.data.retrievedAt,
        date_value: collected.data.retrievedAt.slice(0, 10), date_precision: 'day', date_kind: 'collection_date', metadata_field: 'source_url_evidence.retrievedAt' });
    }
  }
  try {
    const upload = /\/(\d{4}-(?:0[1-9]|1[0-2]))(?:\/|$)/.exec(new URL(first.source_url).pathname);
    if (upload) add({ source_url: first.source_url, source_sha256: sha256(first.source_url), hash_basis: 'url', source_text: '/' + upload[1] + '/',
      date_value: upload[1], date_kind: 'upload_path_date', date_precision: 'month', metadata_field: 'url_path' });
  } catch { warnings.push('No usable source URL for this version.'); }
  const reviewed = lookupReviewedSourceDate(first.source_url, first.source.sha256);
  if (reviewed) {
    if (entries.some(entry => entry.source.pages !== reviewed.originalPages)) throw new Error('PUBLICATION_SOURCE_PAGE_CONFLICT');
    add({ ...reviewed.evidence, hash_basis: 'release_capture', date_kind: 'publication_date', date_precision: 'day' });
  }
  const assertions = evidence.filter(item => ['publication_date', 'stored_publication_date'].includes(item.date_kind));
  const conflicts: PublicationCandidate['conflicts'] = [];
  for (let i = 0; i < assertions.length; i++) for (let j = i + 1; j < assertions.length; j++) {
    const a = assertions[i]; const b = assertions[j];
    if (!a.date_value.startsWith(b.date_value) && !b.date_value.startsWith(a.date_value)) conflicts.push({ item_a: a.evidence_index, item_b: b.evidence_index, detail: 'Contradictory publication metadata or proof.' });
  }
  const proof = conflicts.length ? null : evidence.find(item => item.date_kind === 'publication_date') ?? null;
  let state: PublicationCandidate['publication_date_state'] = proof ? 'known' : 'unknown'; if (conflicts.length) state = 'conflict';
  if (state === 'unknown') warnings.push('Stored dates, upload paths and receipts do not independently establish publication.');
  return { version: 'publication-candidate-v2', state: 'internal_candidate', clientVisible: false, source_id: first.source_id,
    source_url: first.source_url, source_sha256: first.source.sha256, source_pages: first.source.pages, title: first.title,
    publisher: first.publisher, document_class: first.document_class, original_manifest_entries: entries,
    associated_source_ids: entries.map(entry => entry.source_id), associated_identities: [...new Set(entries.map(entry => entry.identity))].sort(),
    associated_chunk_files: entries.map(entry => ({ ...entry.chunks, chunk_count: entry.chunk_count })),
    publication_date: proof?.date_value ?? null, publication_date_state: state, date_precision: proof ? 'day' : null,
    resolved_from: proof, all_evidence: evidence, conflicts, warnings };
}

export interface BuildOptions { manifestPath: string; checkpointDir?: string; maxDocuments?: number; progress?: boolean }
function versionGroups(input: ReturnType<typeof loadValidatedManifest>) {
  const groups = new Map<string, ReleaseManifestEntry[]>();
  for (const doc of input.manifest.documents) { const key = stable([doc.source_url, doc.source.sha256]); groups.set(key, [...groups.get(key) ?? [], doc]); }
  return [...groups].sort(([a], [b]) => a.localeCompare(b, 'en')).map(([key, entries]) => {
    if (new Set(entries.map(entry => entry.source.pages)).size !== 1) throw new Error('PUBLICATION_SOURCE_PAGE_CONFLICT');
    return { key, entries: entries.sort((a, b) => a.source_id.localeCompare(b.source_id, 'en')) };
  });
}

/** A link publishes a fully written file exclusively; existing receipts are never overwritten. */
function writeOnce(path: string, value: string, allowReplay = false) {
  mkdirSync(dirname(path), { recursive: true }); const temporary = join(dirname(path), '.publication-' + randomUUID());
  writeFileSync(temporary, value, { flag: 'wx', mode: 0o600 });
  try { linkSync(temporary, path); }
  catch (error) { if (!allowReplay || !existsSync(path) || inspectFile(path, true).raw !== value) throw error; }
  finally { unlinkSync(temporary); }
}
function checkpointEntry(index: number, groupKey: string, candidate: PublicationCandidate, manifestSha256: string,
  implementationSha256: string, previousSha256: string | null) {
  const body = { version: 'publication-checkpoint-v2', index, groupKey, candidate, manifestSha256, implementationSha256, previousSha256 };
  return { ...body, checkpointSha256: sha256(stable(body)) };
}
function buildCandidates(input: ReturnType<typeof loadValidatedManifest>, groups: ReturnType<typeof versionGroups>, options: BuildOptions, implementation: string) {
  const candidates: PublicationCandidate[] = []; let previous: string | null = null; let resumed = 0;
  let existing: string[] = [];
  if (options.checkpointDir && existsSync(options.checkpointDir)) {
    existing = readdirSync(options.checkpointDir).filter(name => name.startsWith('publication-checkpoint-')).sort();
    if (existing.some((name, index) => name !== 'publication-checkpoint-' + String(index).padStart(6, '0') + '.json') || existing.length > groups.length) throw new Error('PUBLICATION_CHECKPOINT_SEQUENCE');
  }
  const end = Math.min(groups.length, existing.length + (options.maxDocuments ?? groups.length));
  for (let index = 0; index < end; index++) {
    const group = groups[index]; const candidate = buildCandidate(group.entries, input);
    const checkpoint = checkpointEntry(index, group.key, candidate, input.manifestSha256, implementation, previous);
    if (index < existing.length) {
      const stored = inspectFile(join(options.checkpointDir!, existing[index]), true);
      if (stable(JSON.parse(stored.raw)) !== stable(checkpoint)) throw new Error('PUBLICATION_CHECKPOINT_INPUT_OR_PROOF_CHANGED');
      resumed++;
    } else if (options.checkpointDir) writeOnce(join(options.checkpointDir, 'publication-checkpoint-' + String(index).padStart(6, '0') + '.json'), stable(checkpoint) + '\n', true);
    previous = checkpoint.checkpointSha256; candidates.push(candidate);
    if (options.progress) process.stderr.write('Validated document version ' + (index + 1) + '/' + groups.length + '\n');
  }
  return { candidates, resumed };
}
function packageBody(input: ReturnType<typeof loadValidatedManifest>, groups: ReturnType<typeof versionGroups>, candidates: PublicationCandidate[], implementation: string) {
  const covered = new Set(input.manifest.documents.flatMap(d => [d.source_id, d.identity]));
  const coverage = new Map<string, { total: number; known: number; unknown: number; conflict: number }>();
  for (const c of candidates) {
    const row = coverage.get(c.document_class) ?? { total: 0, known: 0, unknown: 0, conflict: 0 };
    row.total++; row[c.publication_date_state]++; coverage.set(c.document_class, row);
  }
  return { package_version: 'publication-evidence-package-v2' as const, state: 'internal_candidate' as const, clientVisible: false as const,
    status: candidates.length === groups.length ? 'complete' as const : 'partial' as const,
    implementation_sha256: implementation, manifest_path: input.path, manifest_sha256: input.manifestSha256,
    retained_manifest: input.raw, retained_publication_register: structuredClone(retainedPublicationRegister),
    document_count: input.manifest.documents.length, processed_document_count: candidates.reduce((n, c) => n + c.associated_source_ids.length, 0),
    total_group_count: groups.length, candidate_count: candidates.length,
    resolved_count: candidates.filter(c => c.publication_date_state === 'known').length,
    unresolved_count: candidates.filter(c => c.publication_date_state === 'unknown').length,
    conflict_count: candidates.filter(c => c.publication_date_state === 'conflict').length,
    candidates, coverage_by_class: Object.fromEntries(coverage),
    unresolved_source_ids: candidates.filter(c => c.publication_date_state === 'unknown').flatMap(c => c.associated_source_ids),
    conflict_source_ids: candidates.filter(c => c.publication_date_state === 'conflict').flatMap(c => c.associated_source_ids),
    omitted_source_ids: input.manifest.registered_source_ids.filter(id => !covered.has(id)), pending_group_keys: groups.slice(candidates.length).map(g => g.key) };
}
type PackageBody = ReturnType<typeof packageBody>;
export type PublicationPackage = PackageBody & { package_sha256: string; prepared_at: string };
function assertUnchanged(input: ReturnType<typeof loadValidatedManifest>) {
  for (const [path, file] of input.checked) if (fileStamp(statSync(path)) !== file.stamp) throw new Error('PUBLICATION_INPUT_CHANGED_BEFORE_FREEZE');
}
export function buildPublicationPackage(options: BuildOptions) {
  if (options.maxDocuments !== undefined && (!Number.isSafeInteger(options.maxDocuments) || options.maxDocuments < 1 || options.maxDocuments > 1000)) throw new Error('PUBLICATION_INVALID_LIMIT');
  const input = loadValidatedManifest(options.manifestPath); const implementation = implementationHash(); const groups = versionGroups(input);
  const { candidates, resumed } = buildCandidates(input, groups, options, implementation);
  assertUnchanged(input); const body = packageBody(input, groups, candidates, implementation);
  const pkg: PublicationPackage = { ...body, package_sha256: sha256(stable(body)), prepared_at: new Date().toISOString() };
  return { package: pkg, documentGroups: candidates.length, resumedGroups: resumed,
    manifestValidation: { valid: true, artifactsChecked: input.checked.size - 1, manifestSha256: input.manifestSha256 } };
}
export function preparePublicationPackage(options: BuildOptions & { outputPath: string }) {
  const outputPath = resolve(options.outputPath); const sha256Path = outputPath + '.sha256';
  if (existsSync(outputPath) || existsSync(sha256Path)) throw new Error('PUBLICATION_OUTPUT_EXISTS');
  const built = buildPublicationPackage(options); const raw = JSON.stringify(built.package, null, 2) + '\n';
  writeOnce(outputPath, raw); writeOnce(sha256Path, sha256(raw) + '\n');
  return { ...built, outputPath, sha256Path };
}

/** Rebuild every assertion from current retained inputs; a rehashed invention is still invalid. */
export function verifyPublicationPackage(packagePath: string) {
  try {
    const path = resolve(packagePath); const raw = inspectFile(path, true);
    const envelope = z.object({ package_version: z.literal('publication-evidence-package-v2'), manifest_path: text, manifest_sha256: digest,
      implementation_sha256: digest, package_sha256: digest, prepared_at: z.iso.datetime(), candidate_count: z.number().int().min(1).max(1000) }).passthrough().parse(JSON.parse(raw.raw));
    const sidecar = inspectFile(path + '.sha256', true).raw.trim();
    if (sidecar !== raw.sha256) throw new Error('PUBLICATION_FILE_HASH_MISMATCH');
    if (envelope.implementation_sha256 !== implementationHash()) throw new Error('PUBLICATION_IMPLEMENTATION_CHANGED');
    const input = loadValidatedManifest(envelope.manifest_path);
    if (input.manifestSha256 !== envelope.manifest_sha256) throw new Error('PUBLICATION_MANIFEST_CHANGED');
    const groups = versionGroups(input);
    if (envelope.candidate_count > groups.length) throw new Error('PUBLICATION_CANDIDATE_COUNT');
    const candidates = groups.slice(0, envelope.candidate_count).map(group => buildCandidate(group.entries, input));
    const body = packageBody(input, groups, candidates, envelope.implementation_sha256);
    const rebuilt = { ...body, package_sha256: sha256(stable(body)), prepared_at: envelope.prepared_at };
    if (stable(rebuilt) !== stable(envelope)) throw new Error('PUBLICATION_SOURCE_DERIVED_PACKAGE_MISMATCH');
    assertUnchanged(input);
    return { valid: true as const, package: rebuilt, packageSha256: rebuilt.package_sha256, fileSha256: raw.sha256,
      candidateCount: rebuilt.candidate_count, knownCount: rebuilt.resolved_count, unknownCount: rebuilt.unresolved_count, conflictCount: rebuilt.conflict_count, errors: [] as string[] };
  } catch (error) { return { valid: false as const, errors: [error instanceof Error ? error.message : 'INVALID_PUBLICATION_PACKAGE'] }; }
}
export function summarizePackage(pkg: PublicationPackage) {
  return ['Publication evidence package v2: ' + pkg.status, 'Documents in manifest: ' + pkg.document_count,
    'Document version groups: ' + pkg.candidate_count + '/' + pkg.total_group_count, 'Known from retained release proof: ' + pkg.resolved_count,
    'Unresolved: ' + pkg.unresolved_count, 'Conflicts: ' + pkg.conflict_count, 'Omitted source identities: ' + pkg.omitted_source_ids.length,
    'Stored metadata alone is not verified publication evidence.'].join('\n');
}
