import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Redis } from '@upstash/redis';
const h = vi.hoisted(() => ({ process: vi.fn(), resolve: vi.fn(), youtube: vi.fn(), classify: vi.fn(), llm: vi.fn(), jobs: [] as string[] }));
vi.mock('@upstash/redis', () => ({ Redis: class {} }));
vi.mock('@/lib/ai/keyword-classifier', () => ({ loadEntities: async () => [], classifyArticle: h.classify }));
vi.mock('@/lib/ai/classifier', () => ({ classifyWithLLM: h.llm }));
vi.mock('@/lib/youtube/client', () => ({ resolveHandle: h.resolve, youtubeGet: h.youtube }));
vi.mock('@/lib/youtube/process-channel', async original => ({ ...await original<typeof import('@/lib/youtube/process-channel')>(), processChannel: h.process }));
vi.mock('@/lib/cron/scheduled-work', () => ({ scheduledWork: async (job: string, _window: number, work: (db: unknown, deadline: number) => Promise<Response>) => { h.jobs.push(job); return work({}, Date.now()+200_000); } }));
import { GET } from '@/app/api/ingest/youtube/route';
beforeEach(() => {
  vi.resetAllMocks(); h.jobs = []; vi.stubEnv('CRON_SECRET', 'fixture'); vi.stubEnv('YOUTUBE_API_KEY', 'fixture');
  h.process.mockImplementation(async channel => ({ channel_handle: channel.handle, channel_name: channel.name,
    channel_id: 'public-channel', videos_fetched: 0, videos_saved: 0, duplicates_skipped: 0, insert_failed: 0,
    failed_reason: null, quota_exceeded: false, insert_errors: [] }));
  h.resolve.mockResolvedValue('public-channel');
  h.youtube.mockImplementation(async endpoint => endpoint==='search' ? {items:[{id:{videoId:'new-video'},snippet:{title:'South Africa public hearing',description:'Public event',publishedAt:'2026-09-30T00:00:00Z',channelId:'public-channel'}}]} : {items:[]});
  h.classify.mockReturnValue([]);
});
function request(shard: number) { return new NextRequest(`https://example.test/api/ingest/youtube?shards=4&shard=${shard}`,{headers:{authorization:'Bearer fixture'}}); }
it('repairs Newzroom and explicitly holds the unavailable source without reshuffling later channels', async () => {
  const shard2 = await GET(request(2));
  expect(await shard2.json()).toMatchObject({health:'healthy',channels_total:29,channels_active:28,channels_held:1,channels_selected:6});
  const selected2 = h.process.mock.calls.map(([channel])=>channel.handle);
  expect(selected2).toContain('@newzroomafrika405');
  expect(selected2).not.toContain('@InsideScoop-ZA');
  expect(selected2).not.toContain('@PalatablePolitics');
  expect(h.jobs).toEqual(['youtube:v2:4:2']);
  h.process.mockClear(); await GET(request(3));
  expect(h.process.mock.calls.map(([channel])=>channel.handle)).toContain('@PalatablePolitics');
  h.process.mockClear(); await GET(request(0));
  expect(h.process.mock.calls.map(([channel])=>channel.handle)).toContain('@ThePenuelShow');
});
it('rejects invalid shards and missing machine authorization before source requests', async () => {
  expect((await GET(new NextRequest('https://example.test/api/ingest/youtube'))).status).toBe(401);
  expect((await GET(request(4))).status).toBe(400);
  expect(h.process).not.toHaveBeenCalled();
});
async function processOne(updateError: { message: string } | null = null) {
  const actual = await vi.importActual<typeof import('@/lib/youtube/process-channel')>('@/lib/youtube/process-channel');
  const lookup = {eq:()=>lookup,maybeSingle:async()=>({data:null,error:null})};
  const db = {from:()=>({select:()=>lookup,
    upsert:async()=>({error:null}),update:()=>({eq:async()=>({error:updateError})})})};
  const result: import('@/lib/youtube/process-channel').IngestResult = {success:false,channels_failed:0,channels_resolved:0,
    videos_seen:0,videos_matched:0,videos_saved:0,videos_classified:0,videos_classification_failed:0,
    videos_classification_pending:0,comments_saved:0,quota_used_estimate:0,quota_exceeded:false,duration_ms:0};
  const channel = await actual.processChannel({handle:'@public',name:'Public source',tier:1},[],{} as Redis,db as unknown as SupabaseClient,{used:0},result,{inlineClassification:false});
  return {result,channel};
}
it('records an unmatched saved video as pending classification rather than a classification failure', async () => {
  const {result,channel} = await processOne();
  expect(result).toMatchObject({videos_saved:1,videos_classification_pending:1,videos_classification_failed:0});
  expect(channel.failed_reason).toBeNull(); expect(h.llm).not.toHaveBeenCalled();
});
it('surfaces a failed classification write instead of counting it as a classified video', async () => {
  h.classify.mockReturnValue([{entity_id:'entity',sentiment_score:0,confidence:0.3}]);
  const {result,channel} = await processOne({message:'private write detail'});
  expect(result).toMatchObject({videos_saved:1,videos_classified:0,videos_classification_failed:1});
  expect(channel.failed_reason).toBe('CLASSIFICATION_WRITE_FAILED'); expect(h.llm).not.toHaveBeenCalled();
});
