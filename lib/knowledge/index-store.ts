import type { createServiceClient } from '@/lib/supabase/server';

type Database = ReturnType<typeof createServiceClient>;
export type Row = { id: string; [key: string]: unknown };
export type Change = { seq: number; chunk_id: string; op: 'upsert' | 'delete'; at: string };
export type State = { cursor: number; diff_count: number | null; diff_since: string | null };
const columns = 'id,parent_document_id,canonical_source_id,chunk_index,title,source_title,institution,document_type,published_at,source_url,source_author,page_start,page_end,source_provenance,classification_status,content,embedding';

export function indexStore(db: Database, index: string, owner: string) {
  const binding = { p_index: index, p_owner: owner };
  function eligible(fields: string, exact = false) {
    return db.from('knowledge_chunks').select(fields, exact ? { count: 'exact' } : {})
      .not('embedding', 'is', null).neq('classification_status', 'rejected');
  }
  return {
    async claim(): Promise<State | null> {
      const { data, error } = await db.rpc('claim_knowledge_index', binding);
      if (error || (data !== null && !Number.isSafeInteger(data?.cursor))) throw new Error('INDEX_CLAIM');
      return data;
    },
    async checkpoint(seq: number | null, diff: number | null, release = false) {
      const { error } = await db.rpc('checkpoint_knowledge_index', {
        ...binding, p_seq: seq, p_diff: diff, p_release: release,
      });
      if (error) throw new Error('INDEX_CHECKPOINT');
    },
    async prune(): Promise<number> {
      const { data, error } = await db.rpc('prune_knowledge_index_changes', {});
      if (error || !Number.isSafeInteger(data) || data < 0 || data > 1000) throw new Error('INDEX_PRUNE');
      return data;
    },
    async changes(cursor: number, size: number): Promise<Change[]> {
      const { data, error } = await db.from('knowledge_index_changes').select('seq,chunk_id,op,at')
        .gt('seq', cursor).order('seq').limit(size);
      if (error || !data) throw new Error('INDEX_CHANGES');
      return data;
    },
    async page(after: string | null, idsOnly: boolean): Promise<Row[]> {
      // PostgREST selects just this page. Use the native UUID btree for both
      // comparison and ordering. Never select the vectors for an ID scan.
      let query = eligible(idsOnly ? 'id' : columns).order('id').limit(idsOnly ? 1000 : 200);
      if (after) query = query.gt('id', after);
      const { data, error } = await query;
      if (error || !data) throw new Error('INDEX_PAGE');
      return data as unknown as Row[];
    },
    async lookup(ids: string[]): Promise<Row[]> {
      // Exact count prevents a truncated Data API response becoming deletes.
      const { data, count, error } = await eligible(columns, true).in('id', ids);
      if (error || !data || count !== data.length) throw new Error('INDEX_LOOKUP');
      return data as unknown as Row[];
    },
  };
}
export type IndexStore = ReturnType<typeof indexStore>;
