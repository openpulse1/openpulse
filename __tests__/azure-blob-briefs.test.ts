import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const h = vi.hoisted(() => ({ service: vi.fn(), render: vi.fn(), upload: vi.fn(), list: vi.fn(), sign: vi.fn(),
  supabaseList: vi.fn(), supabaseSign: vi.fn(), bucketList: vi.fn(), bucketCreate: vi.fn(), supabaseUpload: vi.fn(), storageFrom: vi.fn() }));
vi.mock('@/lib/auth/cron', () => ({ verifyCronSecret: () => true }));
vi.mock('@/lib/storage/blob', () => ({ uploadObject: h.upload, listObjects: h.list, signedReadUrl: h.sign }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: h.service }));
vi.mock('@react-pdf/renderer', () => ({ Document: 'Document', Page: 'Page', View: 'View', Text: 'Text', StyleSheet: { create: (v: unknown) => v }, renderToBuffer: h.render }));
vi.mock('@/lib/ai/deepseek', () => ({ callDeepSeek: vi.fn() }));
vi.mock('@/lib/ai/sentiment', () => ({ getWeightedSentiment: async () => ({ weighted_score: 0, raw_score: 0, sample_count: 0, top_sources: [] }),
  getSentimentTrajectory: async () => ({ dates: [], weighted_scores: [], raw_scores: [], baseline: 0, stddev: 0, active_shifts: [] }) }));
vi.mock('@/lib/ai/cooccurrence', () => ({ getEntityRelationships: async () => [] }));
import { generateClientBrief, getClientBriefs } from '@/lib/ai/pdf-brief';
import { GET as downloadBrief } from '@/app/api/briefs/[clientId]/[filename]/route';
import { GET as listBriefs } from '@/app/api/briefs/[clientId]/route';
import { POST as generateBrief } from '@/app/api/briefs/generate/route';
import { GET as generateAllBriefs } from '@/app/api/briefs/generate-all/route';
import { NextRequest } from 'next/server';

function client(): SupabaseClient {
  const db = { from: (table: string) => {
    const rows: Record<string, unknown> = {
      clients: { id: 'client', name: 'Client' },
      client_watchlist: [{ entity_id: 'entity' }],
      entities: [{ id: 'entity', name: 'Entity' }],
    };
    const data = rows[table] ?? [];
    const result = { data, error: null };
    const query = { select: () => query, eq: () => query, in: () => query, order: () => query, gte: () => query,
      neq: () => query, filter: () => query, limit: () => query, single: async () => result,
      then: (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve) };
    return query;
  }, storage: { listBuckets: h.bucketList, createBucket: h.bucketCreate, from: h.storageFrom } };
  return db as unknown as SupabaseClient;
}

beforeEach(() => {
  vi.resetAllMocks(); vi.stubEnv('OPENPULSE_STORAGE_BACKEND', 'azure-blob'); vi.stubEnv('AZURE_OPENAI_API_KEY', '');
  h.render.mockResolvedValue(Buffer.from('%PDF fixture'));
  h.upload.mockResolvedValue(undefined); h.sign.mockResolvedValue('https://example.test/signed');
  h.storageFrom.mockReturnValue({ list: h.supabaseList, createSignedUrl: h.supabaseSign, upload: h.supabaseUpload });
});
afterEach(() => vi.unstubAllEnvs());

describe('brief storage routing', () => {
  it('uploads the existing client/week path with overwrite and never manages a Supabase bucket', async () => {
    const bytes = await generateClientBrief('client', new Date('2026-10-29T00:00:00Z'), client());
    expect(h.upload).toHaveBeenCalledWith('briefs', 'client/2026-W44.pdf', bytes, { contentType: 'application/pdf', overwrite: true });
    expect(h.bucketList).not.toHaveBeenCalled(); expect(h.bucketCreate).not.toHaveBeenCalled(); expect(h.storageFrom).not.toHaveBeenCalled();
  });

  it('maps only immediate client PDFs in descending name order with one-hour signed URLs', async () => {
    h.list.mockResolvedValue([
      { name: 'client/2026-W43.pdf', createdAt: new Date('2026-10-20T00:00:00Z'), size: 10 },
      { name: 'client/2026-W44.pdf', createdAt: new Date('2026-10-29T00:00:00Z'), size: 20 },
      { name: 'client/readme.txt', size: 1 }, { name: 'client/nested/file.pdf', size: 2 }, { name: 'client-other/file.pdf', size: 3 },
    ]);
    const files = await getClientBriefs('client');
    expect(h.list).toHaveBeenCalledWith('briefs', 'client/');
    expect(files).toEqual([
      { filename: '2026-W44.pdf', path: 'client/2026-W44.pdf', weekEnding: '2026-W44', signedUrl: 'https://example.test/signed', createdAt: '2026-10-29T00:00:00.000Z' },
      { filename: '2026-W43.pdf', path: 'client/2026-W43.pdf', weekEnding: '2026-W43', signedUrl: 'https://example.test/signed', createdAt: '2026-10-20T00:00:00.000Z' },
    ]);
    expect(h.sign).toHaveBeenNthCalledWith(1, 'briefs', 'client/2026-W44.pdf', 3600);
    expect(h.sign).toHaveBeenNthCalledWith(2, 'briefs', 'client/2026-W43.pdf', 3600);
    expect(h.service).not.toHaveBeenCalled(); expect(h.storageFrom).not.toHaveBeenCalled();
  });

  it('retains the unset Supabase listing and signing contract', async () => {
    vi.stubEnv('OPENPULSE_STORAGE_BACKEND', undefined);
    h.supabaseList.mockResolvedValue({ data: [{ name: '2026-W44.pdf', created_at: 'original-date' }, { name: 'notes.txt' }], error: null });
    h.supabaseSign.mockResolvedValue({ data: { signedUrl: 'https://example.test/original' }, error: null });
    expect(await getClientBriefs('client', client())).toEqual([{ filename: '2026-W44.pdf', path: 'client/2026-W44.pdf', weekEnding: '2026-W44', signedUrl: 'https://example.test/original', createdAt: 'original-date' }]);
    expect(h.supabaseList).toHaveBeenCalledWith('client', { sortBy: { column: 'name', order: 'desc' } });
    expect(h.supabaseSign).toHaveBeenCalledWith('client/2026-W44.pdf', 3600);
    expect(h.list).not.toHaveBeenCalled(); expect(h.sign).not.toHaveBeenCalled();
  });

  it('refuses local brief listing and generation before preparing a PDF or using storage', async () => {
    vi.stubEnv('OPENPULSE_STORAGE_BACKEND', 'local-disk');
    await expect(generateClientBrief('client', new Date(), client())).rejects.toThrow('BRIEF_LOCAL_STORAGE_DISABLED');
    await expect(getClientBriefs('client', client())).rejects.toThrow('BRIEF_LOCAL_STORAGE_DISABLED');
    for (const call of [h.service, h.storageFrom, h.bucketList, h.bucketCreate, h.render, h.upload, h.list, h.sign]) {
      expect(call).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['download', () => downloadBrief(new NextRequest('https://app.test/api/briefs/client/week.pdf'),
      { params: Promise.resolve({ clientId: 'client', filename: 'week.pdf' }) })],
    ['list', () => listBriefs(new NextRequest('https://app.test/api/briefs/client'),
      { params: Promise.resolve({ clientId: 'client' }) })],
    ['generate', () => generateBrief(new NextRequest('https://app.test/api/briefs/generate',
      { method: 'POST', body: JSON.stringify({ client_id: 'client' }) }))],
    ['generate all', () => generateAllBriefs(new NextRequest('https://app.test/api/briefs/generate-all'))],
  ])('refuses the local %s route before creating a database client', async (_name, invoke) => {
    vi.stubEnv('OPENPULSE_STORAGE_BACKEND', 'local-disk');
    const response = await invoke();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'BRIEF_LOCAL_STORAGE_DISABLED' });
    expect(h.service).not.toHaveBeenCalled();
    expect(h.storageFrom).not.toHaveBeenCalled();
    expect(h.render).not.toHaveBeenCalled();
  });

  it('rejects an invalid selector before database or storage work', async () => {
    vi.stubEnv('OPENPULSE_STORAGE_BACKEND', 'unknown');
    await expect(generateClientBrief('client', new Date())).rejects.toThrow('INVALID_STORAGE_BACKEND');
    await expect(getClientBriefs('client')).rejects.toThrow('INVALID_STORAGE_BACKEND');
    expect(h.service).not.toHaveBeenCalled(); expect(h.upload).not.toHaveBeenCalled();
  });
});
