import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { installNetworkTrap, makeSupabase, networkAttempts, type SynthArticle } from './agent-eval/harness';
import { createFakeKnowledgeClient, type KnowledgeRowFixture } from './document-retrieval-harness';
import general from './fixtures/knowledge-general-delivery.json';
import e3 from './fixtures/knowledge-passage-ranking.json';
import payment from './fixtures/knowledge-payment-delivery.json';
import excerpts from './fixtures/knowledge-excerpt-regressions.json';
import ifpServices from './fixtures/manifesto-ifp-service-passages.json';
import sourceDateRows from './fixtures/source-date/live-chunks.json';

const h = vi.hoisted(() => ({
  client: null as unknown, kb: null as ReturnType<typeof createFakeKnowledgeClient> | null,
  rpc: [] as KnowledgeRowFixture[], keywords: '', history: [] as Array<{role: string; content: string}>,
  captured: [] as Array<{system: string; user: string}>,
}));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.client }));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({
  from: (table: string) => h.kb!.client.from(table),
  rpc: async (name: string) => ({data: name === 'match_pmg_content' ? [] : h.rpc.map((r,i) => ({
    id:r.id, content:r.content, source_title:r.source_title, document_type:r.document_type,
    chunk_index:r.chunk_index, vector_rank:i+1, rrf_score:0.03, matched_by:'vector',
  })), error:null}),
}) }));
vi.mock('@/lib/knowledge/embed', () => ({embedText:async()=>[0.1]}));
vi.mock('@/lib/ai/deepseek', () => ({callDeepSeek:async()=>({text:h.keywords})}));
vi.mock('@/lib/auth/get-client', () => ({
  getCurrentClientOrThrow:async()=>({id:'client-1',userId:'user-1',plan:'tier2'}),
  handleAuthError:()=>new Response('Unauthorized',{status:401}),
}));
vi.mock('@/lib/redis/paid-usage-guard', () => ({
  acquirePaidUsage:async()=>({ok:true,token:'offline'}),releasePaidUsage:async()=>{},
}));
vi.mock('@/lib/ai/agent-context', async (original) => ({
  ...await original<typeof import('@/lib/ai/agent-context')>(),
  appendAgentSession:async()=>({ok:true,duplicate:false}), updateClientPreferences:async()=>{},
}));
vi.mock('@/lib/ai/agent-data-lifecycle',()=>({persistGroundedMemories:async()=>{}}));
vi.mock('@/lib/ai/pulse-provider',()=>({generatePulseAnswer:async(system:string,user:string)=>{
  h.captured.push({system,user});return {text:'Offline response.',model:'offline',tokensUsed:1};
}}));
import { POST } from '@/app/api/agent/chat/route';
import { buildAgentContext } from '@/lib/ai/agent-context';
import { FINAL_INPUT_TOKEN_BUDGET, buildSystemPrompt } from '@/lib/ai/agent-prompt';
import { MAX_FULL_KNOWLEDGE_CHUNK_CHARS } from '@/lib/knowledge/delivery-limits';

function row(content:string,source:string,index:number,type='research_document'):KnowledgeRowFixture {
  return {id:`${source}:${index}`,passage_id:`${source}:${index}`,content,source_title:source,title:source,
    document_type:type,chunk_index:index,created_at:'2026-09-24T00:00:00Z',topic_tags:[],embedding:[0.1],classification_status:'test'};
}
const articles:SynthArticle[]=Array.from({length:8},(_,i)=>({
  ev:`news-${i}`,id:`news-${i}`,title:`National transport update ${i}`,source_name:'Example News',
  content:'Transport officials announced revised commuter timetables. '+ 'Rail repairs continue. '.repeat(30),
  published_at:'2026-09-24T10:00:00Z',created_at:'2026-09-24T10:00:00Z',platform:'rss',url:`https://example.test/${i}`,
}));
function database(rows:KnowledgeRowFixture[],rpc=rows,news=articles) {
  h.kb=createFakeKnowledgeClient(rows);h.rpc=rpc;
  const {client}=makeSupabase({articles:news,clientId:'client-1'});
  h.client={...client,from(table:string){
    if(table==='agent_sessions') {
      const q={select:()=>q,eq:()=>q,abortSignal:()=>q,maybeSingle:async()=>({data:{messages:h.history},error:null})};return q;
    }
    return client.from(table);
  }};
}
async function ask(question:string,browserHistory=false,storedHistory=false) {
  h.captured=[];
  const extra=browserHistory?{conversation_history:[{role:'user',content:'Earlier unrelated question.'},{role:'assistant',content:'Previous discussion. '.repeat(80)}]}:{};
  const response=await POST(new NextRequest('https://example.test/api/agent/chat',{
    method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({message:question,...extra,...(storedHistory?{session_id:'test-session'}:{})}),
  }));
  const body = await response.text();expect(response.status, body).toBe(200);expect(h.captured).toHaveLength(1);
  const input=h.captured[0];expect(Math.ceil(input.system.length/4)+Math.ceil(input.user.length/4)).toBeLessThanOrEqual(FINAL_INPUT_TOKEN_BUDGET);
  expect(input.user).toContain(question);return input;
}
beforeEach(()=>{
  installNetworkTrap();vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date('2026-09-24T12:00:00Z'));
  h.history=[];h.keywords='';h.captured=[];
  for(const method of ['log','error','warn','info'] as const)vi.spyOn(console,method).mockImplementation(()=>{});
});
afterEach(()=>{expect(networkAttempts()).toEqual([]);vi.useRealTimers();vi.unstubAllGlobals();vi.unstubAllEnvs();vi.restoreAllMocks();});

it.each(general)('$case.id: captured funding evidence reaches the actual provider request with competing news and history',async (capture)=>{
  for(const p of capture.returned)expect(createHash('sha256').update(p.content).digest('hex')).toBe(p.sha256);
  const rows=capture.returned.map((p)=>row(p.content,p.source,p.chunk_index));
  database(rows);h.keywords=capture.case.keywords;
  for(const history of ['none','browser','stored']) {
    h.history=history==='stored'?[{role:'user',content:'Earlier unrelated topic.'},{role:'assistant',content:'Prior discussion. '.repeat(80)}]:[];
    const {system}=await ask(capture.case.question,history==='browser',history==='stored');
    expect(capture.case.evidence.some((e)=>system.includes(e.literal))).toBe(true);
    if(capture.case.co_evidence_any.length)expect(capture.case.co_evidence_any.some((e)=>system.includes(e.literal))).toBe(true);
    expect(system).toContain('My Vote Counts');expect(system).toContain('2023/24');
    expect(system).toContain('Transport officials announced revised commuter timetables.');
  }
});

it('E3: lexical evidence survives competing RPC passages through the real route',async()=>{
  const rows=e3.rows.map((p)=>row(p.content,p.source_title,p.chunk_index,p.document_type));
  database(rows,e3.live_returned_indexes.map((i)=>rows.find((r)=>r.chunk_index===i)!));h.keywords=e3.keywords;
  const {system}=await ask(e3.question,true);
  expect(system).toContain(e3.evidence[0].literal);expect(system).toContain('It is recommended');expect(system).toContain('should consider');
});

it.each([false, true])('E4: delivers the unpaid qualification with the later recommendation (maximum stored history=%s)', async (withHistory) => {
  const title = 'Zondo Commission (State Capture) Report Part IV Vol 4: The Capture of Eskom (2022)';
  const p = excerpts.passages[`${title}#56` as keyof typeof excerpts.passages];
  expect(createHash('sha256').update(p.content).digest('hex')).toBe(p.sha256);
  expect(p.content).toContain('never paid');
  expect(p.content.length).toBeLessThanOrEqual(MAX_FULL_KNOWLEDGE_CHUNK_CHARS);
  database([row(p.content, title, 56, 'report')]);
  h.keywords = 'AnoJ Singh HEA transaction Eskom';
  if (withHistory) h.history = Array.from({length: 20}, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user', content: 'Earlier unrelated discussion. '.repeat(50).slice(0, 1200),
  }));
  const {system} = await ask('What did the Zondo Commission recommend regarding Anoj Singh and the HEA transaction at Eskom?', false, withHistory);
  // Assert the complete stored passage, not just the rule asking for care.
  expect(system).toContain(p.content.trim());
  expect(system).toContain('never paid');
  expect(system).toContain('no direct loss');
  expect(system).toContain('with a view to a possible prosecution of Mr Anoj Singh and Mr Maritz');
});

it.each([5999, 6000, 6001])('bounds full document passages at %i characters without losing the answering excerpt', async (size) => {
  const answer = 'The dam repair cost was R12 million; this was an estimate, not a payment.';
  const content = ('Administrative history. '.repeat(280)).slice(0, size - answer.length - 1) + ' ' + answer;
  database([row(content, 'Dam Repair Report', 0, 'report')]); h.keywords = 'dam repair cost';
  const ctx = await buildAgentContext('client-1', 'What does the report say about the dam repair cost?', h.client as never);
  const delivered = ctx.knowledge_chunks![0].chunk_text;
  expect(delivered).toContain(answer);
  if (size <= MAX_FULL_KNOWLEDGE_CHUNK_CHARS) expect(delivered).toBe(content);
  else expect(delivered.length).toBeLessThanOrEqual(1000);
  const {system} = await ask('What does the report say about the dam repair cost?');
  expect(system).toContain(delivered);
});

it('keeps full text only for the first two document results, leaving later recommendation excerpts available', async () => {
  const rows = Array.from({length:6}, (_, i) => row(
    'Report opening. ' + 'Administrative history. '.repeat(80)
      + `The report recommends dam repair option ${i}; it has not been approved.`, 'Dam Repair Report', i, 'report'));
  database(rows); h.keywords = 'dam repair report';
  const ctx = await buildAgentContext('client-1', 'What does the report recommend for dam repair?', h.client as never);
  expect(ctx.knowledge_chunks).toHaveLength(6);
  for (const [index, chunk] of ctx.knowledge_chunks!.entries()) {
    expect(chunk.chunk_text.length).toBeLessThanOrEqual(index < 2 ? MAX_FULL_KNOWLEDGE_CHUNK_CHARS : 1000);
    if (index < 2) expect(rows.some(r => r.content === chunk.chunk_text)).toBe(true);
  }
  const {system} = await ask('What does the report recommend for dam repair?');
  for (const chunk of ctx.knowledge_chunks!) expect(system).toContain(chunk.chunk_text);
});

it('two named manifestos use 850-character excerpts and keep each party position',async()=>{
  const positions=['The party proposes zero rating VAT on essential foods.','The party opposes increasing VAT on essential foods.'];
  const rows=['ANC','DA'].map((party,i)=>row('Foreword. '+ 'Historical background. '.repeat(80)+positions[i]+' Future plans. '.repeat(30),`${party} 2024 Election Manifesto`,i,'manifesto'));
  database(rows,[]);h.keywords='ANC DA manifesto VAT';
  const question='Compare the ANC and DA 2024 manifestos on VAT.';
  const ctx=await buildAgentContext('client-1',question,h.client as never);
  expect(ctx.manifesto_source_titles).toHaveLength(2);expect(ctx.knowledge_chunks).toHaveLength(2);
  for(const c of ctx.knowledge_chunks!)expect(c.chunk_text.length).toBeLessThanOrEqual(850);
  const {system}=await ask(question,true);
  for(const position of positions)expect(system).toContain(position);
});

it('retains ranked passages without lexical overlap alongside the answering news article',async()=>{
  database(Array.from({length:10},(_,i)=>row('Unrelated historical background. '.repeat(90),'Old encyclopedia',i)));
  const {system}=await ask('What are the transport updates?');
  expect(system).toContain('Transport officials announced revised commuter timetables.');
  expect(system).toContain('Unrelated historical background.');
  expect(system).toContain('knowledge_chunk_count=6');
});

it('matched knowledge still yields at the hard ceiling',async()=>{
  const capture=general[1];database(capture.returned.map((p)=>row(p.content,p.source,p.chunk_index)));h.keywords=capture.case.keywords;
  const ctx=await buildAgentContext('client-1',capture.case.question,h.client as never);
  const system=buildSystemPrompt(ctx,[],'query',42000);
  expect(Math.ceil(system.length/4)+10500).toBeGreaterThan(FINAL_INPUT_TOKEN_BUDGET);
  // The irreducible fixed instructions can require the route refusal backstop;
  // no protected knowledge is allowed to survive that ceiling on its own.
  expect(system).not.toContain(capture.case.evidence[0].literal);
});

it('keeps a payment amount beyond an earlier window that only names the work',async()=>{
  database(payment.returned.map(p=>row(p.content,p.source,p.chunk_index,'report')));h.keywords=payment.case.keywords;
  const {system}=await ask(payment.case.question);
  expect(payment.case.acceptable.some(e=>system.includes(e.literal))).toBe(true);
});


it('keeps PA death-penalty evidence through the 850-character comparison route', async () => {
  const names = ['Patriotic Alliance', 'IFP'];
  const rows = names.map((name, i) => {
    const title = `${name} 2024 Election Manifesto`; const index = i === 0 ? 5 : 2;
    const p = excerpts.passages[`${title}#${index}` as keyof typeof excerpts.passages];
    expect(createHash('sha256').update(p.content).digest('hex')).toBe(p.sha256);
    return row(p.content, title, index, 'manifesto');
  });
  database(rows, rows, []); h.keywords = 'Patriotic Alliance IFP death penalty';
  const {system} = await ask('Compare the Patriotic Alliance and IFP manifestos on the death penalty.');
  expect(system).toContain('reintroduce the death penalty in severe cases of murder');
  expect(system).toContain('Patriotic Alliance 2024 Election Manifesto');
});

it('continues ordinary budget trimming when incidental knowledge matches a general news question', async () => {
  const title = 'EFF 2024 Election Manifesto';
  const rows = [3, 4, 7, 10, 13, 14].map((index) => row(excerpts.passages[`${title}#${index}` as keyof typeof excerpts.passages].content, title, index, 'manifesto'));
  const news = articles.map((a) => ({...a, title:'Load shedding update', content: 'Eskom announced stage 4 load shedding from 16:00 today after multiple generating units tripped at Kusile and Medupi. '.repeat(12)}));
  const question = 'What is the latest on load shedding stages today?';
  database([], [], news);
  const {system: withoutKnowledge} = await ask(question, true);
  database(rows, rows, news);
  const {system} = await ask(question, true);
  // The six ranked excerpts can now exceed the old two-excerpt allowance.
  // Check the cost outside that section and the actual surviving news text.
  const outsideKnowledge = (text: string) => text.replace(/\nKNOWLEDGE BASE:\n[\s\S]*?\nPARLIAMENTARY RECORD \(PMG\):/, '');
  expect(system).toContain('knowledge_chunk_count=6');
  expect(outsideKnowledge(system).length).toBeLessThanOrEqual(outsideKnowledge(withoutKnowledge).length + 100);
  expect(system).toContain('Eskom announced stage 4 load shedding');
  expect(system).toContain('excerpt: omitted for budget');
});


it.each(general)('$case.id: adding a document reference preserves funding evidence and co-evidence', async (capture) => {
  database(capture.returned.map((p) => row(p.content, p.source, p.chunk_index)));
  h.keywords = capture.case.keywords;
  const {system} = await ask(capture.case.question.replace('?', ' according to the report?'), true);
  expect(capture.case.evidence.some((e) => system.includes(e.literal))).toBe(true);
  if (capture.case.co_evidence_any.length) expect(capture.case.co_evidence_any.some((e) => system.includes(e.literal))).toBe(true);
});

it.each(['ANC', 'DA', 'EFF', 'IFP', 'ACDP', 'UDM', 'FF Plus', 'ActionSA', 'BOSA'])('%s: cycle-qualified passages reach the real request without rival cycles', async party => {
  const titles = [`${party} 2024 Election Manifesto`, `${party} 2026 Local Government Elections Manifesto${party === 'EFF' ? ' (24 July 2026 edition)' : party === 'IFP' ? ' (V6)' : ''}`];
  const rows = titles.map((title, i) => row(`The party proposes water repair programme CYCLE_${i}. ` + 'Residents requested reliable water infrastructure. '.repeat(30), title, 0, 'manifesto'));
  for (const [i, year] of [2024, 2026].entries()) {
    database(rows); h.keywords = `${party} water`;
    const { system } = await ask(`What does the ${party} ${year} manifesto propose about water?`, true);
    expect(system).toContain(titles[i]);
    expect(system).toContain(`CYCLE_${i}`);
    expect(system).not.toContain(titles[1 - i]);
    expect(system).not.toContain(`CYCLE_${1 - i}`);
  }
});

it('an unspecified cycle delivers both labelled sources without renaming either one', async () => {
  const titles = ['ANC 2024 Election Manifesto', 'ANC 2026 Local Government Elections Manifesto'];
  database(titles.map((title, i) => row('The party proposes water repairs. '.repeat(30), title, i, 'manifesto')));
  h.keywords = 'ANC water';
  const { system } = await ask('What does the ANC manifesto propose about water?');
  for (const title of titles) expect(system).toContain(title);
});


it('IFP services: the prioritised basic-services sentence survives ranking and excerpt selection', async () => {
  database(ifpServices.map(p => row(p.content, p.source_title, p.chunk_index, p.document_type)), []);
  h.keywords = 'IFP local government services priorities';
  const { system } = await ask('What services does the IFP 2026 local government manifesto prioritise?');
  expect(system).toContain('refuse collection will be prioritised');
});


it.each(['source_line_rows_v1', 'source_record_rows_v1'])('%s: complete labelled records survive retrieval and final provider rendering', async version => {
  const title = 'Municipal staffing report';
  const record = 'Province: KZN; Staffing programme: municipal elections; Count: 1657; Share: 16.57%; Qualification: preliminary only.';
  const body = 'Municipal staffing results. ' + 'The report describes municipal staffing allocations and their scope. '.repeat(25) + record;
  const rows = Array.from({length: 6}, (_, index) => {
    const r = row(body + ` Record group ${index}.`, title, index, 'report');
    const hash = createHash('sha256').update(r.content).digest('hex');
    const words = r.content.split(/\s+/).length;
    const provenance = {
      version: 1, chunker_version: version, source_id: 'SRC-014', source_url: 'https://example.test/report.pdf', source_author: 'IEC',
      publication_date: null, publication_date_state: 'unknown', manifest_sha256: 'a'.repeat(64),
      original_sha256: 'b'.repeat(64), original_file: 'report.pdf', original_pages: 1,
      derivative_sha256: 'c'.repeat(64), derivative_file: 'repaired.pdf', derivative_pages: 1,
      source_content_hash: hash, chunk_sha256: hash, page_reference_basis: 'original_pdf_physical_page_1_based',
      page_start: 1, page_end: 1, derivative_page_start: 1, derivative_page_end: 1,
      word_start: 0, word_end_exclusive: words,
      source_spans: [{derivative_page: 1, original_page: 1, word_start: 0, word_end_exclusive: words}],
      omissions: [], corrections_sha256: 'd'.repeat(64), corrections: null,
    };
    return Object.assign(r, {source_provenance: provenance, source_url: provenance.source_url, source_author: 'IEC', published_at: null, page_start: 1, page_end: 1});
  });
  database(rows); h.keywords = 'municipal staffing report';
  const question = 'What does the report say about municipal staffing allocations?';
  const ctx = await buildAgentContext('client-1', question, h.client as never);
  expect(ctx.knowledge_chunks).toHaveLength(6);
  for (const c of ctx.knowledge_chunks!) {
    expect(c.preserve_whole_source_rows).toBe(true);
    expect(rows.some(r => r.content === c.chunk_text)).toBe(true);
  }
  const {system} = await ask(question, true);
  for (const r of rows) expect(system).toContain(r.content);
  expect(system).toContain(record);
});

it.each([false, true])('retained publication proof reaches the actual answer request with feature=%s', async enabled => {
  vi.stubEnv('SOURCE_DATE_EVIDENCE_ENABLED', String(enabled));
  const source = sourceDateRows[0];
  const fixture = Object.assign(row(source.content, source.source_title, source.chunk_index, source.document_type), source);
  database([fixture], [fixture], []); h.keywords = 'Zondo Commission Godongwana Van Rooyen';
  const context = await buildAgentContext('client-1', 'What does the Zondo report say about Godongwana and the appointment of Van Rooyen?', h.client as never);
  expect(context.knowledge_chunks![0].chunk_text).toBe(source.content);
  const { system } = await ask('What does the Zondo report say about Godongwana and the appointment of Van Rooyen?', true);
  expect(system).toContain(source.content);
  if (enabled) {
    expect(system).toContain('Reported publication day: 2022-04-29 (day precision; publication time unknown)');
    expect(system).toContain('The report is available on the Presidency website.');
    expect(system).toContain('https://www.thepresidency.gov.za/presidency-receives-part-four-state-capture-commission-report');
    expect(system).toContain('dates and roles of events described in it require their own evidence');
  } else expect(system).not.toContain('Reported publication day');
  expect(system).toContain('9 December 2015'); expect(system).toContain('21 November 2018');
  expect(system).toContain('Original PDF pages 119, 120');
});
