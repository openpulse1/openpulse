import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
const h = vi.hoisted(() => ({ service: vi.fn(), render: vi.fn(), generate: vi.fn(), weighted: vi.fn(), trajectory: vi.fn(), relationships: vi.fn(), failure: '', upload: vi.fn() }));
vi.mock('@/lib/supabase/server', () => ({createServiceClient:h.service}));
vi.mock('@react-pdf/renderer', () => ({Document:'Document',Page:'Page',View:'View',Text:'Text',StyleSheet:{create:(v:unknown)=>v},renderToBuffer:h.render}));
vi.mock('@/lib/ai/deepseek', () => ({callDeepSeek:h.generate}));
vi.mock('@/lib/ai/sentiment', () => ({getWeightedSentiment:h.weighted,getSentimentTrajectory:h.trajectory}));
vi.mock('@/lib/ai/cooccurrence', () => ({getEntityRelationships:h.relationships}));
import { generateClientBrief } from '@/lib/ai/pdf-brief';
function client(): SupabaseClient {
  const db = {from:(table:string)=>{
    const data = table==='clients'?{id:'client',name:'Test client'}:table==='client_watchlist'?[{entity_id:'entity'}]:table==='entities'?[{id:'entity',name:'Public entity'}]:[];
    const response = ()=>Promise.resolve({data,error:h.failure===table?{message:'database refused'}:null});
    const q = {select:()=>q,eq:()=>q,in:()=>q,order:()=>q,gte:()=>q,neq:()=>q,filter:()=>q,limit:()=>q,single:response,then:(resolve:(v:unknown)=>unknown)=>response().then(resolve)};
    return q;
  },storage:{listBuckets:async()=>({data:[{name:'briefs'}],error:h.failure==='buckets'?{message:'failed'}:null}),from:()=>({upload:h.upload})}};
  return db as unknown as SupabaseClient;
}
beforeEach(()=>{
  vi.resetAllMocks(); h.failure=''; vi.stubEnv('AZURE_OPENAI_API_KEY','fixture');
  h.weighted.mockResolvedValue({weighted_score:0,raw_score:0,sample_count:0,top_sources:[]});
  h.trajectory.mockResolvedValue({dates:[],weighted_scores:[],raw_scores:[],baseline:0,stddev:0,active_shifts:[]});
  h.relationships.mockResolvedValue([]); h.generate.mockResolvedValue({text:'Public summary'});
  h.render.mockResolvedValue(Buffer.from('%PDF fixture')); h.upload.mockResolvedValue({error:null});
});
afterEach(()=>vi.unstubAllEnvs());
it.each(['entities','narrative_shifts','alerts','articles'])('does not render or upload an apparently empty brief when %s lookup fails',async table=>{
  h.failure=table;
  await expect(generateClientBrief('client',new Date(),client())).rejects.toThrow(/BRIEF_.*_LOOKUP_FAILED/);
  expect(h.generate).not.toHaveBeenCalled(); expect(h.render).not.toHaveBeenCalled(); expect(h.upload).not.toHaveBeenCalled();
});
it('uses the supplied bounded client for sentiment and relationship reads and limits the provider to remaining time',async()=>{
  const db=client(); const deadline=Date.now()+5000;
  await generateClientBrief('client',new Date(),db,deadline);
  expect(h.weighted).toHaveBeenCalledWith('entity',7,db); expect(h.trajectory).toHaveBeenCalledWith('entity',7,db);
  expect(h.relationships).toHaveBeenCalledWith('entity',7,5,db); expect(h.service).not.toHaveBeenCalled();
  expect(h.generate.mock.calls[0][3]).toBeGreaterThan(0); expect(h.generate.mock.calls[0][3]).toBeLessThanOrEqual(5000);
  expect(h.upload).toHaveBeenCalledTimes(1);
});
it('stops before upload if PDF rendering consumes the remaining job budget',async()=>{
  vi.spyOn(Date,'now').mockReturnValue(1000); h.render.mockImplementation(async()=>{vi.mocked(Date.now).mockReturnValue(6000);return Buffer.from('%PDF fixture');});
  await expect(generateClientBrief('client',new Date(),client(),5000)).rejects.toThrow('BRIEF_DEADLINE_EXPIRED');
  expect(h.upload).not.toHaveBeenCalled(); vi.restoreAllMocks();
});
it('does not treat a failed bucket lookup as evidence the bucket is missing',async()=>{
  h.failure='buckets'; await expect(generateClientBrief('client',new Date(),client())).rejects.toThrow('BRIEF_BUCKET_LOOKUP_FAILED');
  expect(h.upload).not.toHaveBeenCalled();
});
