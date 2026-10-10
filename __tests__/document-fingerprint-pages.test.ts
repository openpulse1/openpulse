import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { fingerprintReleaseCorpus } from '@/scripts/ingest-canonical-documents';

const title = 'Verified source';
const rows = Array.from({ length: 83 }, (_, i) => ({
  id: `row-${i}`, source_title: title, chunk_index: i, content: `text ${i}`, ingestion_batch_id: 'run',
}));
function client(change?: (data: Record<string, unknown>, call: number) => void) {
  let call = 0;
  const rpc = vi.fn(async (_name: string, args: { p_offset: number; p_limit: number }) => {
    const data = {
      target_rows: rows.slice(args.p_offset, args.p_offset + args.p_limit),
      target_total: rows.length, target_version_digest: 'a'.repeat(64),
      other_rows: 900, other_documents: 7, other_digest: 'b'.repeat(64),
    };
    change?.(data, call++);
    return { data, error: null };
  });
  return { supabase: { rpc } as unknown as SupabaseClient, rpc };
}

describe('bounded release verification', () => {
  it('reads every target row with at most 40 rows per request and a final version check', async () => {
    const { supabase, rpc } = client();
    const result = await fingerprintReleaseCorpus(supabase, title);
    expect(result.targetRows).toEqual(rows);
    expect(result.target.rows).toBe(83);
    expect(result.others).toEqual({ rows: 900, documents: 7, digest: 'b'.repeat(64) });
    expect(rpc.mock.calls.map(([, a]) => [a.p_offset, a.p_limit])).toEqual([[0, 40], [40, 40], [80, 40], [0, 0]]);
    expect(rpc.mock.calls.every(([name]) => name === 'document_release_fingerprint_page')).toBe(true);
  });

  it.each(['target_version_digest', 'other_digest'])('rejects a changed %s between pages', async field => {
    const { supabase } = client((data, call) => { if (call === 1) data[field] = 'c'.repeat(64); });
    await expect(fingerprintReleaseCorpus(supabase, title)).rejects.toThrow('RELEASE_CORPUS_CHANGED_DURING_READ');
  });

  it('rejects a change after the final content page', async () => {
    const { supabase } = client((data, call) => { if (call === 3) data.other_rows = 901; });
    await expect(fingerprintReleaseCorpus(supabase, title)).rejects.toThrow('RELEASE_CORPUS_CHANGED_DURING_READ');
  });

  it('rejects an empty intermediate page instead of looping', async () => {
    const { supabase } = client((data, call) => { if (call === 1) data.target_rows = []; });
    await expect(fingerprintReleaseCorpus(supabase, title)).rejects.toThrow('INCOMPLETE_RELEASE_FINGERPRINT');
  });

  it('rejects overlapping page rows', async () => {
    const { supabase } = client((data, call) => { if (call === 1) data.target_rows = rows.slice(0, 40); });
    await expect(fingerprintReleaseCorpus(supabase, title)).rejects.toThrow('INVALID_RELEASE_TARGET_ROWS');
  });

  it('rejects an oversized page response', async () => {
    const { supabase } = client((data, call) => { if (call === 0) data.target_rows = rows.slice(0, 41); });
    await expect(fingerprintReleaseCorpus(supabase, title)).rejects.toThrow('INVALID_RELEASE_FINGERPRINT');
  });

  it('checks an empty target without fetching unrelated rows', async () => {
    const { supabase, rpc } = client(data => { data.target_total = 0; data.target_rows = []; });
    expect((await fingerprintReleaseCorpus(supabase, title)).target.rows).toBe(0);
    expect(rpc).toHaveBeenCalledTimes(2);
  });
});
