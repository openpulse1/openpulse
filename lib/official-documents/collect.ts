import type { SupabaseClient } from '@supabase/supabase-js';
import { MAX_REMOTE_DOCUMENT_BYTES } from '@/lib/knowledge/limits';
import { discoverOfficial, officialDownloads, sha256, type OfficialRecord, type OfficialSource } from './catalogues';
import { publisherFetch } from './http';
import { extractPhysicalPages, PHYSICAL_PARSER_VERSION, type PageExtraction } from './paged-pdf';
import { getStorageBackend, localStorageConfig, type StorageBackend } from '@/lib/storage/backend';
import { OFFICIAL_ARCHIVE_BUCKET, openLocalOfficialArchive, type LocalOfficialArchive } from '@/lib/storage/local-official';

export { OFFICIAL_ARCHIVE_BUCKET };
export const OFFICIAL_SOURCES: OfficialSource[] = ['govza-notices', 'madlanga-media'];

export interface CollectionResult {
  source: OfficialSource; discovered: number; records_checked: number; versions_saved: number;
  versions_unchanged: number; review_required: number; failed: number; pending: number; oldest_due_age_hours: number | null; codes: string[]; parked: number;
}

function dbError(error: unknown): void {
  if (error) throw new Error('OFFICIAL_DATABASE_FAILED');
}

/** Content-addressed originals are never overwritten, including after an uncertain upload. */
async function archive(db: SupabaseClient, bytes: Buffer, backend: StorageBackend, local: LocalOfficialArchive | null): Promise<{ hash: string; path: string }> {
  const hash = sha256(bytes); const path = `sha256/${hash}.pdf`;
  if (backend === 'local-disk') {
    if (!local) throw new Error('OFFICIAL_ARCHIVE_FAILED');
    await local.write(path, bytes);
    return { hash, path };
  }
  if (backend === 'azure-blob') return archiveAzure(bytes, hash, path);
  const { error } = await db.storage.from(OFFICIAL_ARCHIVE_BUCKET).upload(path, bytes, { contentType: 'application/pdf', upsert: false });
  if (error) {
    const existing = await db.storage.from(OFFICIAL_ARCHIVE_BUCKET).download(path);
    if (existing.error || !existing.data || sha256(Buffer.from(await existing.data.arrayBuffer())) !== hash) {
      throw new Error('OFFICIAL_ARCHIVE_FAILED');
    }
  }
  return { hash, path };
}

async function archiveAzure(bytes: Buffer, hash: string, path: string): Promise<{ hash: string; path: string }> {
  const { createObjectIfAbsent, downloadObject } = await import('@/lib/storage/blob');
  try {
    if (await createObjectIfAbsent(OFFICIAL_ARCHIVE_BUCKET, path, bytes, 'application/pdf') === 'created') return { hash, path };
  } catch { /* Reconcile a possibly completed creation without overwriting the original. */ }
  try {
    if (sha256(await downloadObject(OFFICIAL_ARCHIVE_BUCKET, path)) !== hash) throw new Error('OFFICIAL_ARCHIVE_FAILED');
  } catch {
    throw new Error('OFFICIAL_ARCHIVE_FAILED');
  }
  return { hash, path };
}

/** Isolated live-verification seam; production collection keeps its content-addressed path. */
export async function archiveForVerification(bytes: Buffer, prefix: string): Promise<{ hash: string; path: string }> {
  if (getStorageBackend() !== 'azure-blob' || !/^_b2c-verify\/[A-Za-z0-9-]+$/.test(prefix)) {
    throw new Error('INVALID_ARCHIVE_VERIFICATION_PREFIX');
  }
  const hash = sha256(bytes);
  return archiveAzure(bytes, hash, `${prefix}/sha256/${hash}.pdf`);
}

async function saveVersion(db: SupabaseClient, row: OfficialRecord, download: { download: string; reference: string }, deadline: number,
  backend: StorageBackend, local: LocalOfficialArchive | null): Promise<{
  saved: boolean; reviewRequired: boolean;
}> {
  const bytes = await publisherFetch(download.download, deadline, { maxBytes: MAX_REMOTE_DOCUMENT_BYTES });
  if (bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('OFFICIAL_PDF_INVALID');
  const original = await archive(db, bytes, backend, local);
  const identity = { source_key: row.source_key, native_id: row.native_id, raw_sha256: original.hash,
    metadata_sha256: row.metadata_sha256, download_reference: download.reference, parser_version: PHYSICAL_PARSER_VERSION };
  const existing = await db.from('official_document_versions').select('extraction_status').match(identity).maybeSingle();
  dbError(existing.error);
  if (existing.data) return { saved: false, reviewRequired: existing.data.extraction_status !== 'ready_for_review' };
  let extraction: PageExtraction | undefined;
  try { extraction = await extractPhysicalPages(bytes, deadline); } catch { /* Original remains available for manual extraction. */ }
  const pages = extraction?.pages ?? [];
  const { error } = await db.from('official_document_versions').upsert({ ...identity,
    metadata: row.metadata, storage_bucket: OFFICIAL_ARCHIVE_BUCKET, storage_path: original.path,
    size_bytes: bytes.length, pages, page_count: extraction?.page_count ?? null,
    text_sha256: sha256(JSON.stringify(pages)),
    extraction_status: extraction?.status ?? 'extraction_failed',
  }, { onConflict: 'source_key,native_id,raw_sha256,metadata_sha256,download_reference,parser_version', ignoreDuplicates: true });
  dbError(error);
  return { saved: true, reviewRequired: extraction?.status !== 'ready_for_review' };
}

export async function collectOfficialSource(db: SupabaseClient, source: OfficialSource, deadline: number): Promise<CollectionResult> {
  const backend = getStorageBackend();
  const config = localStorageConfig();
  const local = config ? await openLocalOfficialArchive(config.root) : null;
  const discovered = await discoverOfficial(source, deadline);
  const observed = await db.rpc('observe_official_documents', { p_records: discovered.records });
  dbError(observed.error);
  const pending = await db.from('official_document_sources').select('*').eq('source_key', source)
    .lte('next_check_at', new Date().toISOString()).order('next_check_at')
    .order('metadata->>publication_date', { ascending: false, nullsFirst: false }).order('native_id').limit(40);
  dbError(pending.error);
  const result: CollectionResult = { source, discovered: discovered.records.length, records_checked: 0,
    versions_saved: 0, versions_unchanged: 0, review_required: 0, failed: 0, pending: 0, oldest_due_age_hours: null, codes: [], parked: 0 };
  for (const row of (pending.data ?? []) as (OfficialRecord & {consecutive_failures: number})[]) {
    // Leave enough time for a bounded download, extraction and durable receipt.
    if (deadline - Date.now() < 50_000) break;
    try {
      const downloads = await officialDownloads(row, deadline, discovered.publicKey);
      for (const download of downloads) {
        if (deadline - Date.now() < 35_000) throw new Error('OFFICIAL_DEADLINE');
        const version = await saveVersion(db, row, download, deadline, backend, local);
        result.versions_saved += Number(version.saved);
        result.versions_unchanged += Number(!version.saved);
        result.review_required += Number(version.reviewRequired);
      }
      const write = await db.from('official_document_sources').update({
        next_check_at: new Date(Date.now() + 7 * 86400_000).toISOString(), last_checked_at: new Date().toISOString(), error_code: null, consecutive_failures: 0,
      }).match({ source_key: source, native_id: row.native_id, metadata_sha256: row.metadata_sha256 }).select('native_id').single();
      if (write.error || !write.data) throw new Error('OFFICIAL_DATABASE_FAILED');
      result.records_checked++;
    } catch (failure) {
      if (failure instanceof Error && (failure.message.startsWith('LOCAL_ARCHIVE_')
        || ['OFFICIAL_DATABASE_FAILED', 'OFFICIAL_ARCHIVE_FAILED', 'OFFICIAL_DEADLINE'].includes(failure.message))) throw failure;
      const failures = row.consecutive_failures + 1;
      if (failures >= 3) result.parked++;
      else result.failed++;
      // The stored code stays COLLECTION_FAILED (the column allows only that); the log line
      // carries the specific code so a repeatedly failing document can be diagnosed.
      const code = failure instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/u.test(failure.message) ? failure.message : 'UNCLASSIFIED';
      if (failures < 3) result.codes.push(code);
      const write = await db.from('official_document_sources').update({ error_code: 'COLLECTION_FAILED', consecutive_failures: failures,
        next_check_at: new Date(Date.now() + (failures >= 3 ? 24 : 6) * 3600_000).toISOString(), last_checked_at: new Date().toISOString(),
      }).match({ source_key: source, native_id: row.native_id, metadata_sha256: row.metadata_sha256 }).select('native_id').single();
      if (write.error || !write.data) throw new Error('OFFICIAL_DATABASE_FAILED');
    }
  }
  const now = Date.now();
  const dueBy = new Date(now).toISOString();
  const count = await db.from('official_document_sources').select('*', { head: true, count: 'exact' }).eq('source_key', source)
    .lte('next_check_at', dueBy);
  dbError(count.error); result.pending = count.count ?? 0;
  if (result.pending > 0) {
    const oldest = await db.from('official_document_sources').select('next_check_at').eq('source_key', source)
      .lt('consecutive_failures', 3).lte('next_check_at', dueBy).order('next_check_at').limit(1).maybeSingle();
    dbError(oldest.error);
    if (oldest.data) result.oldest_due_age_hours = (now - Date.parse(oldest.data.next_check_at)) / 3_600_000;
  }
  return result;
}
