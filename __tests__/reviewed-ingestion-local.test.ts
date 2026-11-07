/** Opt-in integration against disposable Postgres/PostgREST, never production.
 * IEC_LOCAL_REST_URL=http://127.0.0.1:55439 IEC_REVIEWED_MANIFEST=... IEC_REVIEWED_SHA256=... */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { createHmac, randomBytes } from 'node:crypto';
import { loadReviewedBatch } from '../scripts/lib/reviewed-document-batch';
import { runReviewedIngestion } from '../scripts/ingest-reviewed-documents';
import { canonicalRowsDigest, contentHash, parseRegisterCsv, prepareDocument } from '../scripts/ingest-canonical-documents';
import { hydrateCitations } from '../lib/knowledge/hydrate-citations';
import type { AgentContext } from '../types';
import { buildSystemPrompt } from '../lib/ai/agent-prompt';

vi.mock('../lib/knowledge/embed', () => ({ embedText: vi.fn(async () => Array(1536).fill(0.01)) }));
vi.mock('../lib/knowledge/extract-keywords', () => ({ extractKeywords: vi.fn(async () => 'electoral proclamation') }));

const enabled = !!process.env.IEC_LOCAL_REST_URL;
const base = process.env.IEC_LOCAL_REST_URL ?? 'http://127.0.0.1:55439';
if (new URL(base).hostname !== '127.0.0.1') throw new Error('Integration tests require a disposable loopback database');
if (enabled && !process.env.IEC_LOCAL_JWT_SECRET) throw new Error('Local test JWT secret is required');
const secret = process.env.IEC_LOCAL_JWT_SECRET ?? randomBytes(32).toString('hex');
const segment = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const body = `${segment({ alg: 'HS256', typ: 'JWT' })}.${segment({ role: 'service_role', exp: Math.floor(Date.now() / 1000) + 3600 })}`;
const token = `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
const client = createClient(base, token, { auth: { persistSession: false, autoRefreshToken: false } });
const manifest = process.env.IEC_REVIEWED_MANIFEST ?? '';
const receipt = process.env.IEC_REVIEWED_SHA256 ?? '';
const embeds = vi.fn(async (texts: string[]) => texts.map((_, i) => Array(1536).fill((i + 1) / 1000)));
const args = [`--manifest=${manifest}`, `--manifest-sha256=${receipt}`, '--phase=new', '--execute'];

describe.runIf(enabled)('reviewed ingestion through local PostgREST and atomic SQL promotion', () => {
  beforeAll(async () => {
    const { data, error } = await client.from('knowledge_chunks').select('id').limit(1);
    if (error) throw new Error(JSON.stringify(error));
    if (data?.length) throw new Error('Expected an empty disposable integration database');
    const sentinel = await client.from('knowledge_chunks').insert({ source_title: 'Unrelated document',
      title: 'Unrelated document', document_type: 'report', content: 'Untouched source text', chunk_index: 0, total_chunks: 1 });
    if (sentinel.error) throw new Error(JSON.stringify(sentinel.error));
    process.env.NEXT_PUBLIC_SUPABASE_URL = base;
    process.env.SUPABASE_SERVICE_ROLE_KEY = token;
  });

  it('publishes and verifies every reviewed chunk while preserving the unrelated document', async () => {
    const batch = loadReviewedBatch(manifest, receipt);
    for (const id of batch.sourceIds) {
      expect(await runReviewedIngestion([...args, `--source-id=${id}`], async () => ({ supabase: client, embedBatch: embeds }))).toBe(0);
    }
    const { data, error } = await client.from('knowledge_chunks').select('*').not('source_provenance', 'is', null);
    if (error) throw error;
    expect(data).toHaveLength(440);
    expect(data?.every(r => r.source_url && r.source_author && r.source_provenance.manifest_sha256 === receipt)).toBe(true);
    const proclamation = data!.find(r => r.source_provenance.source_id === 'SRC-011');
    expect(proclamation).toMatchObject({ page_start: 3, page_end: 4 });
    expect(proclamation.source_provenance).toMatchObject({ derivative_page_start: 1, derivative_page_end: 2 });
    expect(data!.filter(r => r.source_provenance.source_id === 'SRC-014').every(r => r.published_at === null)).toBe(true);
    expect(embeds).toHaveBeenCalledTimes(7);
    expect((await client.from('knowledge_chunk_staging').select('id')).data).toEqual([]);
  }, 120000);

  it('refuses an identical replay before embedding or writing another run', async () => {
    const before = embeds.mock.calls.length;
    expect(await runReviewedIngestion([...args, '--source-id=SRC-011'], async () => ({ supabase: client, embedBatch: embeds }))).toBe(1);
    expect(embeds).toHaveBeenCalledTimes(before);
    const runs = await client.from('knowledge_ingestion_runs').select('id');
    expect(runs.data).toHaveLength(7);
  });

  it('returns source references through the actual keyword search and vector-result hydration', async () => {
    const { searchKnowledgeBaseHybrid } = await import('../lib/knowledge/search');
    const response = await searchKnowledgeBaseHybrid('proclamation government gazette 55162', 6, 'proclamation 55162');
    const result = response.results.find(r => r.source.includes('55162'));
    expect(result?.section).toContain('Original PDF pages 3, 4');
    expect(result?.section).toContain('Published: 2026-08-07');
    expect(result?.source_provenance?.manifest_sha256).toBe(receipt);
    const [hydrated] = await hydrateCitations(client, [{ id: result!.id, source: result!.source,
      source_type: result!.source_type, chunk_index: result!.chunk_index, content: result!.content }]);
    expect(hydrated.page_start).toBe(3);
    expect(hydrated.section).toContain(result!.source_url!);
    const context = { client: { id: 'local-test', name: 'Local test', plan: 'tier2' },
      client_memory: [], watchlist: [], recent_alerts: [], top_articles: [],
      pipeline_stats: { total_articles: 0, articles_last_24h: 0, active_feeds: 0 },
      context_window_date: '2026-10-07', user_query: 'What does the election proclamation say?',
      is_document_grounded_query: true, has_knowledge_base_evidence: true,
      knowledge_chunks: [{ document_name: hydrated.source, chunk_text: hydrated.content,
        source_type: hydrated.source_type, section: hydrated.section }],
    } as AgentContext;
    for (const grounded of [true, false]) {
      const rendered = buildSystemPrompt({ ...context, is_document_grounded_query: grounded }, [], 'query');
      expect(rendered).toContain('Original PDF pages 3, 4');
      expect(rendered).toContain(result!.source_url!);
      expect(rendered).toContain('Published: 2026-08-07');
    }
  });

  it('rejects unbound pages and malformed nested metadata at the database boundary', async () => {
    const source = (await client.from('knowledge_chunks').select('*').not('source_provenance', 'is', null).limit(1)).data![0];
    const before = canonicalRowsDigest([source]);
    for (const update of [{ source_provenance: null },
      { source_provenance: { ...source.source_provenance, original_pages: null } },
      { source_provenance: { ...source.source_provenance, source_spans: [{ original_page: null }] } },
      { page_start: 9999 }]) {
      expect((await client.from('knowledge_chunks').update(update).eq('id', source.id)).error).not.toBeNull();
    }
    const after = await client.from('knowledge_chunks').select('*').eq('id', source.id);
    expect(canonicalRowsDigest(after.data!)).toBe(before);
  });

  it('retrieves through the real vector RPC and hydrates pages without a keyword fallback', async () => {
    const { embedText } = await import('../lib/knowledge/embed');
    const { searchKnowledgeBaseHybrid } = await import('../lib/knowledge/search');
    const vector = Array.from({ length: 1536 }, (_, i) => i === 0 ? 1 : 0);
    const source = await client.from('knowledge_chunks').select('id')
      .eq('source_provenance->>source_id', 'SRC-011').single();
    if (source.error) throw source.error;
    const updated = await client.from('knowledge_chunks').update({ embedding: vector }).eq('id', source.data.id);
    if (updated.error) throw updated.error;
    const rpc = await client.rpc('match_knowledge_chunks', {
      query_embedding: vector, query_keywords: '', match_count: 1,
    });
    if (rpc.error) throw rpc.error;
    expect(rpc.data).toHaveLength(1);
    expect(rpc.data[0]).toMatchObject({ id: source.data.id, matched_by: 'vector', vector_rank: 1 });
    expect(rpc.data[0]).not.toHaveProperty('page_start');
    expect(rpc.data[0]).not.toHaveProperty('source_provenance');
    vi.mocked(embedText).mockResolvedValueOnce(vector);
    const response = await searchKnowledgeBaseHybrid('zxqvvectorprobe', 1, '');
    expect(response.vectorAttempted).toBe(true);
    expect(response.keywordFallbackUsed).toBe(false);
    expect(response.sourceTitleFallbackUsed).toBe(false);
    expect(response.results).toHaveLength(1);
    expect(response.results[0]).toMatchObject({ id: source.data.id, retrieval_method: 'vector',
      page_start: 3, page_end: 4, source_provenance: { manifest_sha256: receipt } });
    expect(response.results[0].section).toContain('Original PDF pages 3, 4');
    expect(response.results[0].section).toContain('Published: 2026-08-07');
  });

  it('rolls back a promotion with forged provenance and preserves all published bytes', async () => {
    const batch = loadReviewedBatch(manifest, receipt);
    const row = parseRegisterCsv(batch.registerText).find(r => r.source_id === 'SRC-011')!;
    const outcome = await prepareDocument(row, batch.roots);
    if (outcome.status !== 'ready') throw new Error('Preparation failed');
    const prepared = batch.bind(outcome.prepared);
    const corpus = (await client.from('knowledge_chunks').select('*')).data!;
    const header = await client.from('knowledge_ingestion_runs').insert({ source_title: row.source_title,
      source_root: 'repaired', source_file_path: row.ingestion_source_path, source_file_hash: row.ingestion_source_sha256,
      source_content_hash: prepared.sourceContentHash, expected_chunk_count: 1, parser_version: 'pdf_parse_v1',
      chunker_version: 'chunk_text_v1', embedding_model_version: 'local-test-only', provenance_manifest_sha256: receipt }).select('id').single();
    if (header.error) throw header.error;
    const text = 'Forged content that does not match its source chunk hash';
    const stage = await client.from('knowledge_chunk_staging').insert({ ingestion_run_id: header.data.id,
      chunk_index: 0, content: text, content_hash: contentHash(text), embedding: Array(1536).fill(0.01),
      document_type: 'policy_document', ...prepared.publication, page_start: 3, page_end: 4,
      source_provenance: prepared.provenance![0] });
    if (stage.error) throw stage.error;
    const promotion = await client.rpc('promote_staged_document', { p_run_id: header.data.id });
    expect(promotion.error?.message).toContain('provenance does not match');
    const after = (await client.from('knowledge_chunks').select('*')).data!;
    expect(canonicalRowsDigest(after)).toBe(canonicalRowsDigest(corpus));
  });
});
