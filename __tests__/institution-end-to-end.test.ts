import { beforeAll, afterAll, beforeEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { NextRequest } from 'next/server';
import { localDatabase, jsonLiteral, literal } from './fixtures/institution-acceptance/database';
import { makeSupabase } from './agent-eval/harness';
import { prepareReconciliation, writeReconciliationPackage } from '@/lib/entities/non-parliament-evidence';
import { loadInstitutionRegisterCollection, institutionCollectionIdentities, validateInstitutionCollection } from '@/lib/entities/connectors/institutions';
import { prepareInstitutionPublication, publishInstitutions } from '@/lib/entities/institution-publication';
import { createEntityEvidenceRepository } from '@/lib/entities/repository';
import { createConnectionRepository } from '@/lib/entities/connection-repository';
import { prepareInstitutionCorpus, verifyInstitutionCorpus } from '@/lib/entities/institution-corpus-package';
import { loadVerifiedEntityEvidence } from '@/lib/entities/evidence';
import { loadEntityDetailEvidence, loadWatchlistEvidencePreviews } from '@/lib/entities/dashboard-evidence';
import { sha256, stableJson } from '@/lib/entities/discovery';
import { refreshPublishedEntityRegisters } from '@/lib/entities/refresh-published-registers';
const h = vi.hoisted(() => ({ repository: null as unknown, db: null as unknown, requests: [] as { system: string; user: string }[] }));
vi.mock('@/lib/entities/repository', async original => ({ ...await original<typeof import('@/lib/entities/repository')>(), createEntityEvidenceRepository: (...args: unknown[]) => {
  if (args[0] === h.db) return h.repository;
  throw new Error('USE_ACTUAL_REPOSITORY_FACTORY');
} }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.db }));
vi.mock('@/lib/auth/get-client', () => ({ getCurrentClientOrThrow: async () => ({ id:'client-A',userId:'user-A',plan:'tier2' }), handleAuthError: () => new Response(null,{ status:401 }) }));
vi.mock('@/lib/redis/paid-usage-guard', () => ({ acquirePaidUsage: async () => ({ok:true,token:'local'}),releasePaidUsage:async()=>{} }));
vi.mock('@/lib/ai/pulse-provider', () => ({ generatePulseAnswer: async (system:string,user:string) => { h.requests.push({system,user});return {text:'Local intercepted response.',model:'fixture',tokensUsed:1}; } }));
vi.mock('@/lib/knowledge/search', async original => ({ ...await original<typeof import('@/lib/knowledge/search')>(),searchKnowledgeBaseHybrid:async()=>({results:[],sources:[],vectorAttempted:false,keywordFallbackUsed:false}),searchPmgContent:async()=>[] }));
vi.mock('@/lib/knowledge/extract-keywords', () => ({extractKeywords:async(q:string)=>q}));
vi.mock('@/lib/ai/agent-data-lifecycle', () => ({persistGroundedMemories:async()=>{}}));
import { POST } from '@/app/api/agent/chat/route';

describe.skipIf(!process.env.ENTITY_TEST_CONTAINER)('institution publication to real request using isolated PostgreSQL', () => {
  let local: ReturnType<typeof localDatabase>;
  let factory: typeof createEntityEvidenceRepository;
  let collection: ReturnType<typeof loadInstitutionRegisterCollection>;
  let request: ReturnType<typeof prepareInstitutionPublication>;
  let identities: ReturnType<typeof institutionCollectionIdentities>;
  const sources: {id:string;content:string;source_url:string;published_at:string;page_start:number;page_end:number}[]=[];
  const directory=mkdtempSync(join(tmpdir(),'institution-acceptance-'));
  beforeAll(async () => {
    local=localDatabase();
    factory=(await vi.importActual<typeof import('@/lib/entities/repository')>('@/lib/entities/repository')).createEntityEvidenceRepository;
    const base=resolve('__tests__/fixtures/non-parliament-v2');
    const census=join(base,'canonical-entities.json'),manifest=join(base,'captures.json'),pkg=join(directory,'package.json');
    writeReconciliationPackage(prepareReconciliation(census,manifest),pkg);
    collection=loadInstitutionRegisterCollection(pkg,census,manifest);
    identities=institutionCollectionIdentities(collection);
    const entities=JSON.parse(readFileSync(census,'utf8'));
    local.admin(`insert into entities(id,name,slug,type,metadata) select x.id,x.name,x.id::text,x.type::entity_type,x.metadata from jsonb_to_recordset(${jsonLiteral(entities)}) x(id uuid,name text,type text,metadata jsonb);`);
    request=prepareInstitutionPublication(collection);
    const invalid=structuredClone(request);
    invalid.corrections.sort((a,b)=>a.entityId.localeCompare(b.entityId));
    invalid.corrections[invalid.corrections.length-1].binding.evidence.sourceSha256='f'.repeat(64);
    expect(()=>local.admin(`set role service_role;select publish_institution_correction(${jsonLiteral(invalid)});`)).toThrow();
    expect(JSON.parse(local.admin("select jsonb_build_array((select count(*) from entity_register_versions),(select count(*) from entity_authority_bindings),(select count(*) from entity_publication_receipts));"))).toEqual([0,0,0]);
    for(const identity of identities) {
      const original=entities.find((entity:{id:string})=>entity.id===identity.canonicalId);
      expect(JSON.parse(local.admin(`select to_jsonb(type) from entities where id=${literal(identity.canonicalId)};`))).toBe(original.type);
    }
    const result=await publishInstitutions(local.db,collection);
    expect(result.replayed).toBe(false);
    for (const [i,identity] of identities.entries()) {
      const row={id:`30000000-0000-4000-8000-00000000000${i+1}`,content:`${identity.name} released a synthetic acceptance report. ${identity.aliases[0]} said the fixture report was complete.`,
        source_url:`https://fixture.invalid/institution-${i}`,published_at:'2026-10-14T00:00:00Z',page_start:7+i,page_end:8+i};
      sources.push(row);
      local.admin(`insert into knowledge_chunks select x.* from jsonb_to_record(${jsonLiteral(row)}) x(id uuid,content text,source_url text,published_at timestamptz,page_start integer,page_end integer);`);
    }
    const registerPath=join(directory,'register.json'),input=join(directory,'corpus.jsonl');
    writeFileSync(registerPath,JSON.stringify(collection));
    writeFileSync(input,sources.map(row=>JSON.stringify({table:'knowledge_chunks',row})).join('\n')+'\n');
    const options={registerPath,inputPaths:[input],outputDir:join(directory,'batch')};
    const batch=await prepareInstitutionCorpus(options);
    expect((await verifyInstitutionCorpus(options)).valid).toBe(true);
    const readRows=(path:string)=>readFileSync(path,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line));
    const observations=readRows(batch.observationsPath),connections=readRows(batch.connectionsPath);
    expect(observations).toHaveLength(6);expect(connections).toHaveLength(6);
    const staged=await local.db.rpc('stage_entity_discovery_observations',{p_rows:observations});expect(staged.error).toBeNull();
    expect((await createConnectionRepository(local.db).storeEvidence(connections)).inserted).toBe(6);
  },30000);
  beforeEach(()=>{vi.stubEnv('ENTITY_DISCOVERY_ENABLED','true');vi.stubEnv('ENTITY_APPOINTMENTS_ENABLED','false');h.requests=[];
    h.db=makeSupabase({clientId:'client-A',clients:[{id:'client-A',name:'Local client'}],entities:[],articles:[]}).client;
    h.repository=factory(local.db);
  });
  afterAll(()=>{local?.close();rmSync(directory,{recursive:true,force:true});vi.unstubAllEnvs();});
  it('publishes all three corrections and bindings in one real transaction',()=>{
    expect(JSON.parse(local.admin("select jsonb_build_array((select count(*) from entity_authority_bindings),(select count(*) from entity_evidence_connections),(select count(*) from entity_publication_receipts));"))).toEqual([3,6,1]);
    const rows=JSON.parse(local.admin("select jsonb_agg(jsonb_build_object('name',name,'type',type)) from entities where id in ('744d772b-bbe5-4b7a-9e0b-447e00f83d09','633ceca5-d4d8-4fd0-8b45-6993f84fa19f','5f1c682b-82de-4b4d-9335-eb003727fbb8');"));
    expect(rows.map((r:{name:string})=>r.name).sort()).toEqual(['Hawks','IPID','NPA']);expect(rows.every((r:{type:string})=>r.type==='institution')).toBe(true);
  });
  it('exposes stored connections through the actual lookup function',async()=>{const result=await local.db.rpc('lookup_entity_evidence',{p_identity_keys:[identities[0].identityKey],p_limit:5,p_cursor:null});expect(result.error).toBeNull();expect(result.data).toHaveLength(2);});
  it('exact replay does not create additional rows',async()=>{expect((await publishInstitutions(local.db,collection)).replayed).toBe(true);});
  it('rejects conflicting replay',()=>{expect(()=>local.admin(`set role service_role;select publish_institution_correction(${jsonLiteral({...request,manifest:{tampered:true}})});`)).toThrow();});
  it('denies anonymous publication and evidence access',()=>{expect(()=>local.admin(`set role anon;select publish_institution_correction(${jsonLiteral(request)});`)).toThrow();expect(()=>local.admin('set role anon;select * from entity_evidence_connections;')).toThrow();});
  it.each(['NPA','IPID','Hawks'])('resolves %s through the actual repository and preserves its own source',async alias=>{
    const identity=identities.find(item=>item.aliases.includes(alias))!;
    const repository=factory(local.db);expect(await repository.findQueryIdentities(`Tell me about ${alias}`)).toEqual([identity.identityKey]);
    const bundle=await loadVerifiedEntityEvidence(repository,identity.identityKey,Date.now());
    expect(bundle?.profile.evidence.sourceUrl).toBe(identity.authorityUri);expect(bundle?.profile.evidence.recordText).toBe(identity.sourceText);expect(bundle?.passages).toHaveLength(2);
  });
  it.each(['NPA','IPID','Hawks'])('directory search resolves %s by canonical and full official name',async alias=>{
    const identity=identities.find(item=>item.aliases.includes(alias))!;
    for (const query of [alias,identity.name]) {
      const profiles=await factory(local.db).searchDirectoryProfiles(query,Date.now());
      expect(profiles.map(profile=>profile.identityKey)).toEqual([identity.identityKey]);
      expect(profiles[0].existingEntityId).toBe(identity.canonicalId);
      expect(profiles[0].evidence.sourceUrl).toBe(identity.authorityUri);
    }
  });
  it('keeps unapproved aliases and surnames unresolved',async()=>{const repository=factory(local.db);expect(await repository.findQueryIdentities('Zuma')).toEqual([]);expect(await repository.findQueryIdentities('DPCI')).toEqual([]);});
  async function chat(alias:string,documentQuery=true) {
    h.repository=factory(local.db);
    const response=await POST(new NextRequest('https://app.test/api/agent/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({message:documentQuery ? `What did ${alias} report?` : `Tell me about ${alias}`})}));
    expect(response.status).toBe(200);await response.text();return h.requests.at(-1)!.system;
  }
  it.each(['NPA','IPID','Hawks'])('delivers %s stored passages into the final provider request',async alias=>{
    const index=identities.findIndex(item=>item.aliases.includes(alias));const text=await chat(alias);
    expect(text).toContain(sources[index].content);expect(text).toContain(sources[index].source_url);expect(text).toContain(sources[index].id);
    expect(text).toContain(`"physicalPage":${sources[index].page_start}`);expect(text).toContain(`"physicalPageEnd":${sources[index].page_end}`);
  });
  it('entity and watchlist adapters use the same stored citations',async()=>{
    const repo=createConnectionRepository(local.db,factory(local.db));const id=identities[0].canonicalId;
    expect((await loadEntityDetailEvidence(repo,id))?.citations).toHaveLength(2);
    expect((await loadWatchlistEvidencePreviews(repo,[id])).get(id)?.latest).toHaveLength(2);
  });
  it('withdraws changed source text from the final request',async()=>{
    const row=sources[0];local.admin(`update knowledge_chunks set content='Corrected source without prior institution statement.' where id=${literal(row.id)};`);
    try {expect(await chat(identities[0].aliases[0])).not.toContain(row.content);}finally{local.admin(`update knowledge_chunks set content=${literal(row.content)} where id=${literal(row.id)};`);}
  });
  it('withdraws deleted sources from both dashboard and final request',async()=>{
    const row=sources[0];local.admin(`delete from knowledge_chunks where id=${literal(row.id)};`);
    try {
      expect(await chat(identities[0].aliases[0])).not.toContain(row.content);
      const repo=createConnectionRepository(local.db,factory(local.db));
      expect((await loadEntityDetailEvidence(repo,identities[0].canonicalId))?.citations).toEqual([]);
    } finally {
      local.admin(`insert into knowledge_chunks select x.* from jsonb_to_record(${jsonLiteral(row)}) x(id uuid,content text,source_url text,published_at timestamptz,page_start integer,page_end integer);`);
    }
  });
  it('withdraws a revoked register from query resolution and final request',async()=>{
    local.admin("update entity_register_heads set revoked=true where register_id='za-non-parliament-institutions';");
    try {expect(await factory(local.db).findQueryIdentities('NPA')).toEqual([]);expect(await chat('NPA')).not.toContain(sources[identities.findIndex(identity=>identity.aliases.includes('NPA'))].content);}finally{local.admin('update entity_register_heads set revoked=false;');}
  });
  it('withdraws identity evidence when a competing canonical alias appears',async()=>{
    const id='40000000-0000-4000-8000-000000000001';
    local.admin(`insert into entities(id,name,slug,type,metadata) values(${literal(id)},'Different institution','conflict-test','institution','{"aliases":["National Prosecuting Authority"]}'::jsonb);`);
    try {expect(await factory(local.db).findQueryIdentities('NPA')).toEqual([]);expect(await factory(local.db).searchDirectoryProfiles('National Prosecuting Authority',Date.now())).toEqual([]);expect(await chat('NPA')).not.toContain(sources[identities.findIndex(identity=>identity.aliases.includes('NPA'))].content);}
    finally {local.admin(`delete from entities where id=${literal(id)};`);}
  });
  it.each([process.env.ENTITY_TEST_CORPUS ?? resolve('__tests__/fixtures/institution-corpus/synthetic.jsonl')])('stores batch connections from %s across the shared reader',async input=>{
    const rawRows=readFileSync(input,'utf8').trim().split('\n').map(line=>JSON.parse(line));
    const columns={
      articles:'id uuid,title text,content text,url text,published_at timestamptz,platform text',
      knowledge_chunks:'id uuid,content text,source_url text,published_at timestamptz,page_start integer,page_end integer',
      pmg_content:'id uuid,title text,body text,source_url text,published_at timestamptz',
    };
    for(const record of rawRows) {
      const table=record.table as keyof typeof columns;
      if(!Object.hasOwn(columns,table))throw new Error('UNEXPECTED_FIXTURE_TABLE');
      local.admin(`insert into ${table} select x.* from jsonb_to_record(${jsonLiteral(record.row)}) x(${columns[table]});`);
    }
    const batch=await prepareInstitutionCorpus({registerPath:join(directory,'register.json'),inputPaths:[input],outputDir:join(directory,'all-tables-'+sha256(input).slice(0,12))});
    const readRows=(path:string)=>readFileSync(path,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line));
    const staged=await local.db.rpc('stage_entity_discovery_observations',{p_rows:readRows(batch.observationsPath)});expect(staged.error).toBeNull();
    expect((await createConnectionRepository(local.db).storeEvidence(readRows(batch.connectionsPath))).inserted).toBe(batch.manifest.connectionsAccepted);
    const classes=new Set<string>();
    const returned=new Set<string>();
    for(const identity of identities) {
      const reader=createConnectionRepository(local.db,factory(local.db));
      let cursor: string | null=null;
      for(let pageNumber=0;pageNumber<10;pageNumber++) {
        const page=await reader.lookupEntityEvidence(identity.canonicalId,50,cursor);
        for(const citation of page.citations) { classes.add(citation.sourceClass);returned.add(citation.connectionId); }
        cursor=page.nextCursor;if(!cursor)break;
      }
    }
    expect(classes).toEqual(new Set(['news','document','parliament']));
    const accepted=readRows(batch.connectionsPath);
    for(const connection of accepted)expect(returned.has(connection.id)).toBe(true);
    const delivered=await chat('NPA',false);
    expect(accepted.some(connection=>delivered.includes('\"sourceId\":\"'+connection.sourceRecordId.split(':')[0]+'\"'))).toBe(true);
  },30000);
  it('bounds multi-entity previews and retains an independently readable next page',async()=>{
    const npa=identities.find(identity=>identity.aliases.includes('NPA'))!;
    const ids=identities.map(identity=>identity.canonicalId);
    const repository=factory(local.db);
    await repository.prefetchQuery('',undefined,ids);
    const snapshot=await local.db.rpc('load_entity_query_context_v2',{
      p_names:[],p_words:[],p_archive_versions:[],p_entity_ids:ids,
    });
    expect(snapshot.error).toBeNull();
    expect(snapshot.data.evidence.filter((row:{body:{identityKey:string}})=>row.body.identityKey===npa.identityKey)).toHaveLength(3);
    const page=await repository.connectionReader().lookupEntityEvidence(npa.canonicalId,2);
    expect(page.citations).toHaveLength(2);expect(page.nextCursor).not.toBeNull();
    const next=await createConnectionRepository(local.db,factory(local.db)).lookupEntityEvidence(npa.canonicalId,2,page.nextCursor);
    expect(next.citations).toHaveLength(2);
    expect(next.citations.every(citation=>!page.citations.some(first=>first.connectionId===citation.connectionId))).toBe(true);
  });
  it('rejects a rehashed forged register record',()=>{
    const forged=structuredClone(collection);forged.snapshot.records[0].name='Invented institution';forged.receipt.snapshotSha256=sha256(stableJson(forged.snapshot));
    expect(()=>validateInstitutionCollection(forged)).toThrow('REGISTER_ARCHIVE_MISMATCH');
  });
  it('refreshes institution evidence without reassigning immutable authority bindings',async()=>{
    const identity=identities.find(item=>item.aliases.includes('NPA'))!;
    const before=await loadVerifiedEntityEvidence(factory(local.db),identity.identityKey,Date.now(),5);
    expect(before?.passages.length).toBeGreaterThan(0);
    const archive=JSON.parse(collection.raw);
    const manifest=JSON.parse(archive.manifest);
    const fetcher:typeof fetch=async input=>{
      const source=archive.package.sources.find((row:{source_url:string})=>row.source_url===String(input));
      const file=manifest.sources.find((row:{key:string})=>row.key===source?.key)?.html_file;
      if(!file)throw new Error('unavailable');
      return new Response(archive.files[file],{headers:{'content-type':'text/html; charset=utf-8'}});
    };
    local.admin("update entity_register_heads set observed_at=now()-interval '2 days' where register_id='za-non-parliament-institutions';");
    expect(await refreshPublishedEntityRegisters(local.db,Date.now()+30000,fetcher)).toEqual([{registerId:'za-non-parliament-institutions',status:'refreshed'}]);
    expect(local.admin('select count(*) from entity_authority_bindings;')).toBe('3');
    const after=await loadVerifiedEntityEvidence(factory(local.db),identity.identityKey,Date.now(),5);
    expect(after?.passages).toEqual(before?.passages);
    expect(await chat('NPA')).toContain(before!.passages[0].text);
  },30000);
});
