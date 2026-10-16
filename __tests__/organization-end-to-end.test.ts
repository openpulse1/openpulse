import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeAll, afterAll, describe, it, expect, vi } from 'vitest';
import { localDatabase, jsonLiteral, literal } from './fixtures/institution-acceptance/database';
import { sha256 } from '../lib/entities/discovery';
import { prepareOrganizationArchive, type OrganizationCapture } from '../lib/entities/organization-source';
import { buildOrganizationCollection, organizationCollectionIdentities } from '../lib/entities/connectors/organizations';
import { prepareOrganizationPublication, publishOrganizations } from '../lib/entities/organization-publication';
import { createEntityEvidenceRepository } from '../lib/entities/repository';
import { createConnectionRepository } from '../lib/entities/connection-repository';
import { buildInstitutionEvidenceConnection } from '../lib/entities/connections';
import { observeExtractedNames } from '../lib/entities/surface-observations';
import { loadVerifiedEntityEvidence } from '../lib/entities/evidence';
import { appendEntityEvidence } from '../lib/entities/runtime';
import { prepareInstitutionCorpus,verifyInstitutionCorpus } from '../lib/entities/institution-corpus-package';
import { createPublishedCorpusConnector } from '../lib/entities/published-corpus-connections';
import { scanCorpusBatch } from '../lib/entities/corpus-discovery';
import { refreshPublishedEntityRegisters } from '../lib/entities/refresh-published-registers';
import { createRequestConnectionRepository } from '../lib/entities/request-connection-repository';
const h = vi.hoisted(() => ({ db: null as unknown, repository: null as unknown, requests: [] as string[] }));
vi.mock('@/lib/entities/repository', async (original) => {
    const actual = await original<typeof import('@/lib/entities/repository')>();
    return { ...actual, createEntityEvidenceRepository: (db: Parameters<typeof actual.createEntityEvidenceRepository>[0]) => db === h.db ? h.repository : actual.createEntityEvidenceRepository(db) };
});
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.db }));
vi.mock('@/lib/auth/get-client', () => ({ getCurrentClientOrThrow: async () => ({ id: 'client-A', userId: 'user-A', plan: 'tier2' }), handleAuthError: () => new Response(null, { status: 401 }) }));
vi.mock('@/lib/redis/paid-usage-guard', () => ({ acquirePaidUsage: async () => ({ ok: true, token: 'local' }), releasePaidUsage: async () => { } }));
vi.mock('@/lib/ai/pulse-provider', () => ({ generatePulseAnswer: async (system: string) => { h.requests.push(system); return { text: 'Local intercepted response.', model: 'fixture', tokensUsed: 1 }; } }));
vi.mock('@/lib/knowledge/search', async (original) => ({ ...await original<typeof import('@/lib/knowledge/search')>(), searchKnowledgeBaseHybrid: async () => ({ results: [], sources: [], vectorAttempted: false, keywordFallbackUsed: false }), searchPmgContent: async () => [] }));
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async (q: string) => q }));
vi.mock('@/lib/ai/agent-data-lifecycle', () => ({ persistGroundedMemories: async () => { } }));
import { POST } from '@/app/api/agent/chat/route';
import { NextRequest } from 'next/server';
import { makeSupabase } from './agent-eval/harness';
describe.skipIf(!process.env.ENTITY_TEST_CONTAINER)('organizations through real PostgreSQL and shared retrieval', () => {
    let local: ReturnType<typeof localDatabase>;
    let collection: ReturnType<typeof buildOrganizationCollection>;
    let identities: ReturnType<typeof organizationCollectionIdentities>;
    const rows: Array<{
        id: string;
        content: string;
        source_url: string;
        published_at: string;
        page_start: number;
        page_end: number;
    }> = [];
    beforeAll(async () => {
        local = localDatabase();
        const base = '__tests__/fixtures/entity-appointment-proof/parliament-parties';
        const receipt = JSON.parse(readFileSync(base + '.meta.json', 'utf8'));
        const party: OrganizationCapture = { kind: 'parliament_parties', ...receipt, raw: readFileSync(base + '.html', 'utf8') };
        const captured = new Date(Date.now() - 1000).toISOString();
        const synthetic = (kind: OrganizationCapture['kind'], sourceUrl: string, raw: string): OrganizationCapture => ({ kind, sourceUrl, raw, sourceSha256: sha256(raw), retrievedAt: captured });
        const census = JSON.parse(readFileSync('__tests__/fixtures/non-parliament-v2/canonical-entities.json', 'utf8'));
        const archive = prepareOrganizationArchive([party,
            synthetic('cipc_record', 'https://www.cipc.co.za/fixture-record', 'Official Name: Example Mining Ltd\nRegistration No: 2024/123456/07\nEnterprise Type: Private Company'),
            synthetic('mdb_record', 'https://www.demarcation.org.za/fixture-record', 'Official Name: Example Municipality\nMunicipal Code: EX123\nGeographic Type: Local Municipality\nMap Version: 2026-final')], census);
        collection = buildOrganizationCollection(archive);
        identities = organizationCollectionIdentities(collection);
        expect(archive.deferrals.some(e => e.name === 'Build One South Africa')).toBe(true);
        local.admin(`insert into entities(id,name,slug,type,metadata) select x.id,x.name,x.id::text,x.type::entity_type,x.metadata from jsonb_to_recordset(${jsonLiteral(census)}) x(id uuid,name text,type text,metadata jsonb);`);
        const invalid = prepareOrganizationPublication(collection);
        invalid.corrections.at(-1)!.binding.evidence.sourceSha256 = 'f'.repeat(64);
        expect(() => local.admin(`set role service_role;select publish_organization_identities(${jsonLiteral(invalid)});`)).toThrow();
        expect(local.admin('select count(*) from entity_register_versions;')).toBe('0');
        expect((await publishOrganizations(local.db, collection)).replayed).toBe(false);
        const selected = identities.filter(e => ['Democratic Alliance', 'Example Mining Ltd', 'Example Municipality'].includes(e.name));
        expect(selected).toHaveLength(3);
        for (const [index, identity] of selected.entries()) {
            const geography=identity.entityType==='context'?` (municipal code ${identity.geographicCode}, boundary version ${identity.boundaryVersion})`:'';
            const row = { id: `60000000-0000-4000-8000-00000000000${index + 1}`, content: `${identity.name}${geography} appears in this synthetic report about procurement.`, source_url: `https://fixture.invalid/organization-${index}`,
                published_at: '2026-10-15T00:00:00Z', page_start: 3, page_end: 4 };
            rows.push(row);
            local.admin(`insert into knowledge_chunks select x.* from jsonb_to_record(${jsonLiteral(row)}) x(id uuid,content text,source_url text,published_at timestamptz,page_start integer,page_end integer);`);
            const observations = observeExtractedNames({ sourceIdentity: 'knowledge_chunks', sourceRecordId: row.id+':0', text: row.content, sourceSha256: sha256(row.content), sourceUrl: row.source_url, publishedAt: row.published_at,
                sourceClass: 'document', pageStart: 3, pageEnd: 4 }, [identity.name]);
            const staged = await local.db.rpc('stage_entity_discovery_observations', { p_rows: observations });
            expect(staged.error).toBeNull();
            const connections = observations.map(o => buildInstitutionEvidenceConnection(o, identity.identityKey, identities, collection.receipt.snapshotSha256));
            expect((await createConnectionRepository(local.db).storeEvidence(connections)).inserted).toBe(1);
        }
    }, 30000);
    afterAll(() => { local?.close(); vi.unstubAllEnvs(); });
    it('preserves existing party UUIDs and creates only new authority-backed records', () => {
        expect(identities.find(e => e.name === 'Democratic Alliance')?.canonicalId).toBe('61bf3875-18bb-43d8-b9a6-ec68bbd488b5');
        expect(local.admin("select count(*) from entities where name='Democratic Alliance';")).toBe('1');
        expect(local.admin("select metadata->>'geographicCode' from entities where name='Example Municipality';")).toBe('EX123');
        expect(local.admin("select metadata->>'boundaryVersion' from entities where name='Example Municipality';")).toBe('2026-final');
        expect(local.admin("select keywords @> array['National Coloured Congress','NCC'] from entities where name='National Coloured Congress';")).toBe('t');
    });
    it('loads fresh identity, source and passage checks in one network round trip',async()=>{
        vi.stubEnv('ENTITY_DISCOVERY_ENABLED','true');vi.stubEnv('ENTITY_APPOINTMENTS_ENABLED','false');
        h.db=makeSupabase({clientId:'client-A',clients:[{id:'client-A',name:'Local client'}],entities:[],articles:[]}).client;
        const durations:number[]=[];
        for(let run=0;run<10;run++){
            local.networkReads.length=0;h.repository=createEntityEvidenceRepository(local.db);
            const started=performance.now();
            const repo=h.repository as ReturnType<typeof createEntityEvidenceRepository>;
            await repo.prefetchQuery('Tell me about Democratic Alliance');
            const keys=await repo.findQueryIdentities('Tell me about Democratic Alliance');
            const bundles=await Promise.all(keys.map(key=>loadVerifiedEntityEvidence(repo,key,Date.now(),5)));
            durations.push(performance.now()-started);expect(bundles).toHaveLength(1);expect(bundles[0]?.passages).toHaveLength(1);
            expect(local.networkReads).toEqual(['load_entity_query_context_v2']);
        }
        const warm=durations.slice(1).sort((a,b)=>a-b);
        const report={coldEntityContextMs:Math.round(durations[0]),warmMedianMs:Math.round(warm[Math.floor(warm.length/2)]),
            warmP95Ms:Math.round(warm.at(-1)!),networkReadsPerRequest:1,additionalWaitAllowanceMs:250,environment:'isolated local PostgreSQL'};
        if(process.env.ENTITY_TEST_REPORT_DIR)writeFileSync(join(process.env.ENTITY_TEST_REPORT_DIR,'query-latency.json'),JSON.stringify(report,null,2)+'\n');
    });
    it.each(['Democratic Alliance', 'Example Mining Ltd', 'Example Municipality'])('queries %s through the shared reader and request assembly', async (name) => {
        const repo = createEntityEvidenceRepository(local.db), identity = identities.find(e => e.name === name)!;
        expect(await repo.findQueryIdentities(`Tell me about ${name}`)).toContain(identity.identityKey);
        const bundle = await loadVerifiedEntityEvidence(repo, identity.identityKey, Date.now());
        expect(bundle?.passages).toHaveLength(1);
        const delivered = appendEntityEvidence('System', 'Question', [bundle!], 10000, true);
        expect(delivered).toContain(rows.find(e => e.content.startsWith(name))!.content);
        expect(delivered).toContain('"physicalPage":3');
        const page = await createConnectionRepository(local.db, createEntityEvidenceRepository(local.db)).lookupEntityEvidence(identity.canonicalId);
        expect(page.citations).toHaveLength(1);
    });
    it.each(['Democratic Alliance', 'Example Mining Ltd', 'Example Municipality'])('delivers %s to the actual final chat request', async (name) => {
        vi.stubEnv('ENTITY_DISCOVERY_ENABLED', 'true');
        vi.stubEnv('ENTITY_APPOINTMENTS_ENABLED', 'false');
        h.db = makeSupabase({ clientId: 'client-A', clients: [{ id: 'client-A', name: 'Local client' }], entities: [], articles: [] }).client;
        h.repository = createEntityEvidenceRepository(local.db);
        h.requests = [];
        const response = await POST(new NextRequest('https://app.test/api/agent/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: `What did ${name} report?` }) }));
        expect(response.status).toBe(200);
        await response.text();
        const row = rows.find(e => e.content.startsWith(name))!;
        expect(h.requests.at(-1)).toContain(row.content);
        expect(h.requests.at(-1)).toContain(row.id);
    });
    it('resolves explicit party aliases', async () => expect(await createEntityEvidenceRepository(local.db).findQueryIdentities('What did DA report?')).toContain(identities.find(e => e.name === 'Democratic Alliance')!.identityKey));
    it('omits verified immutable archives while reading current owners and sources again',async()=>{
        const identity=identities.find(e=>e.name==='Democratic Alliance')!;
        const first=await local.db.rpc('load_entity_query_context_v2',{p_names:[],p_words:[],p_archive_versions:[],p_entity_ids:[identity.canonicalId]});
        expect(first.error).toBeNull();expect(first.data.archives).toHaveLength(1);
        const warm=await local.db.rpc('load_entity_query_context_v2',{p_names:[],p_words:[],p_archive_versions:[collection.receipt.snapshotSha256],p_entity_ids:[identity.canonicalId]});
        expect(warm.error).toBeNull();expect(warm.data.archives).toEqual([]);
        expect(warm.data.heads).toHaveLength(1);expect(warm.data.bindings).toHaveLength(1);expect(warm.data.sources).toHaveLength(1);
    });
    it('preloads a bounded dashboard request in one statement and rejects another entity ID',async()=>{
        const identity=identities.find(e=>e.name==='Democratic Alliance')!;local.networkReads.length=0;
        const reader=createRequestConnectionRepository(local.db,[identity.canonicalId]);
        expect((await reader.lookupEntityEvidence(identity.canonicalId,5)).citations).toHaveLength(1);
        expect(local.networkReads).toEqual(['load_entity_query_context_v2']);
        await expect(reader.lookupEntityEvidence('00000000-0000-4000-8000-000000000000')).rejects.toThrow('ENTITY_NOT_IN_REQUEST');
    });
    it('withdraws changed sources from a warm query without trusting cached ownership or source records',async()=>{
        const identity=identities.find(e=>e.name==='Democratic Alliance')!,row=rows.find(e=>e.content.startsWith(identity.name))!;
        const warm=await createRequestConnectionRepository(local.db,[identity.canonicalId]).lookupEntityEvidence(identity.canonicalId,5);
        expect(warm.citations).toHaveLength(1);
        local.admin(`update knowledge_chunks set content='Corrected source' where id=${literal(row.id)};`);
        try{expect((await createRequestConnectionRepository(local.db,[identity.canonicalId]).lookupEntityEvidence(identity.canonicalId,5)).citations).toEqual([]);}
        finally{local.admin(`update knowledge_chunks set content=${literal(row.content)} where id=${literal(row.id)};`);}
    });
    it('keeps the compact query service-only and validates cache and entity bounds',()=>{
        expect(()=>local.admin("set role anon;select load_entity_query_context_v2('{}','{}','{}','{}');")).toThrow();
        expect(()=>local.admin("set role authenticated;select load_entity_query_context_v2('{}','{}','{}','{}');")).toThrow();
        expect(()=>local.admin("select load_entity_query_context_v2('{}','{}',array['invalid'],'{}');")).toThrow();
        expect(()=>local.admin("select load_entity_query_context_v2('{}','{}','{}',array['invalid']);")).toThrow();
    });
    it('replays without duplicate identities or connections', async () => expect((await publishOrganizations(local.db, collection)).replayed).toBe(true));
    it('replays an existing observation without attempting another source-text insert',async()=>{
        const payload=JSON.parse(local.admin('select payload from entity_discovery_observations order by id limit 1;'));
        local.admin("create function deny_observation_reinsert() returns trigger language plpgsql as $$ begin raise exception 'REPLAY_MUST_NOT_WRITE'; end $$; create trigger deny_reinsert before insert on entity_discovery_observations for each row execute function deny_observation_reinsert();");
        try{
            const replay=await local.db.rpc('stage_entity_discovery_observations',{p_rows:[payload]});
            expect(replay.error).toBeNull();expect(replay.data).toEqual({inserted:0,unchanged:1});
            expect(()=>local.admin(`select stage_entity_discovery_observations(${jsonLiteral([{...payload,name:'Altered name'}])});`)).toThrow('DISCOVERY_REPLAY_CONFLICT');
        }finally{local.admin('drop trigger deny_reinsert on entity_discovery_observations;drop function deny_observation_reinsert();');}
    });
    it('denies anonymous access to the combined evidence read',()=>{
        expect(()=>local.admin("set role anon;select load_entity_query_context(array[]::text[],array[]::text[]);")).toThrow();
    });
    it('prepares, verifies, executes and recovers through the real command-line lifecycle', () => {
        const directory = mkdtempSync(join(tmpdir(), 'organization-publication-local-'));
        try {
            const archive = JSON.parse(collection.raw), censusRaw = JSON.stringify(archive.census);
            writeFileSync(join(directory, 'census.json'), censusRaw);
            const captures = archive.captures.map((capture: OrganizationCapture, index: number) => {
                const path = `capture-${index}.txt`;
                writeFileSync(join(directory, path), capture.raw);
                const { raw: retained, ...metadata } = capture;
                expect(retained).toBeTruthy();
                return { ...metadata, path };
            });
            writeFileSync(join(directory, 'input.json'), JSON.stringify({ version: 'organization-input-v1', censusPath: 'census.json', censusSha256: sha256(censusRaw), captures }));
            const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', resolve('scripts/prepare-organization-publication.ts'), ...args], { encoding: 'utf8', timeout: 30000 }));
            const output = join(directory, 'package'), prepared = cli('prepare', '--manifest', join(directory, 'input.json'), '--out', output);
            expect(cli('verify', '--dir', output).publicationHash).toBe(prepared.publicationHash);
            expect(cli('execute', '--dir', output, '--container', process.env.ENTITY_TEST_CONTAINER!, '--database', local.database).status).toBe('replayed_locally');
            expect(cli('recover', '--hash', prepared.publicationHash, '--container', process.env.ENTITY_TEST_CONTAINER!, '--database', local.database).receipt.id).toBe(prepared.publicationHash);
        }
        finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 30000);
    it('withdraws changed source text', async () => {
        const row = rows[0];
        local.admin(`update knowledge_chunks set content='Corrected source' where id=${literal(row.id)};`);
        try {
            const identity = identities.find(e => row.content.startsWith(e.name))!;
            const page = await createConnectionRepository(local.db, createEntityEvidenceRepository(local.db)).lookupEntityEvidence(identity.canonicalId);
            expect(page.citations).toEqual([]);
        }
        finally {
            local.admin(`update knowledge_chunks set content=${literal(row.content)} where id=${literal(row.id)};`);
        }
    });
    it('withdraws revoked organization registers', async () => {
        local.admin("update entity_register_heads set revoked=true where register_id='za-verified-organizations';");
        try {
            expect(await createEntityEvidenceRepository(local.db).findQueryIdentities('Democratic Alliance')).toEqual([]);
        }
        finally {
            local.admin("update entity_register_heads set revoked=false where register_id='za-verified-organizations';");
        }
    });
    it('refreshes the register without replacing canonical IDs or immutable bindings', async () => {
        const archive = JSON.parse(collection.raw);
        const census = JSON.parse(local.admin("select jsonb_agg(jsonb_build_object('id',id,'name',name,'type',type::text,'metadata',metadata)) from entities;"));
        const refreshed = buildOrganizationCollection(prepareOrganizationArchive(archive.captures.map((capture: OrganizationCapture) => ({ ...capture, retrievedAt: new Date(Date.now() - 1).toISOString() })), census));
        const result = await publishOrganizations(local.db, refreshed);
        expect(result.bindingsInserted).toBe(0);
        expect(result.bindingsReused).toBe(identities.length);
        expect(local.admin('select count(*) from entity_authority_bindings;')).toBe(String(identities.length));
        expect(local.admin("select metadata->>'registrationNumber' from entities where name='Example Mining Ltd';")).toBe('2024/123456/07');
        const party = identities.find(e => e.name === 'Democratic Alliance')!;
        const page = await createConnectionRepository(local.db, createEntityEvidenceRepository(local.db)).lookupEntityEvidence(party.canonicalId);
        expect(page.citations).toHaveLength(1);
        collection=refreshed;identities=organizationCollectionIdentities(refreshed);
    });
    it('revalidates connections after refresh while preserving immutable stored evidence',async()=>{
        const connector=await createPublishedCorpusConnector(local.db,Date.now()+30000);
        const sources=rows.map(row=>({sourceIdentity:'knowledge_chunks',sourceRecordId:row.id,text:row.content,sourceSha256:sha256(row.content),sourceUrl:row.source_url,
            publishedAt:row.published_at,sourceClass:'document' as const,pageStart:row.page_start,pageEnd:row.page_end}));
        expect(await connector.connect(sources)).toEqual({observations:3,inserted:0,unchanged:3,deferred:0});
        expect(local.admin(`select count(*) from entity_evidence_connections where allocation_version_id=${literal(collection.receipt.snapshotSha256)};`)).toBe('0');
    });
    it('runs automatic connection writes before advancing a complete corpus sweep',async()=>{
        const result=await scanCorpusBatch(local.db,'knowledge_chunks',Date.now()+30000);
        expect(result).toMatchObject({records:3,sweepComplete:true,connectionsInserted:0,connectionsUnchanged:3});
        expect(local.admin("select completed_sweeps from entity_discovery_scan_progress where source='knowledge_chunks';")).toBe('1');
    });
    it.skipIf(!process.env.ENTITY_TEST_CORPUS)('stores existing real corpus rows and delivers their party evidence to PULSE',async()=>{
        const input=process.env.ENTITY_TEST_CORPUS!,directory=mkdtempSync(join(tmpdir(),'organization-real-corpus-'));
        try{
            const columns={articles:'id uuid,title text,content text,url text,published_at timestamptz,platform text',
                knowledge_chunks:'id uuid,content text,source_url text,published_at timestamptz,page_start integer,page_end integer',
                pmg_content:'id uuid,title text,body text,source_url text,published_at timestamptz'};
            const sourceRows=readFileSync(input,'utf8').trim().split('\n').map(line=>JSON.parse(line));
            for(const record of sourceRows){
                const table=record.table as keyof typeof columns;if(!Object.hasOwn(columns,table))throw new Error('INVALID_CORPUS_TABLE');
                local.admin(`insert into ${table} select x.* from jsonb_to_record(${jsonLiteral(record.row)}) x(${columns[table]});`);
            }
            const registerPath=join(directory,'register.json');writeFileSync(registerPath,JSON.stringify(collection));
            const options={registerPath,inputPaths:[input],outputDir:join(directory,'batch')};
            const batch=await prepareInstitutionCorpus(options);expect((await verifyInstitutionCorpus(options)).valid).toBe(true);
            const readRows=(path:string)=>readFileSync(path,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line));
            const observations=readRows(batch.observationsPath),connections=readRows(batch.connectionsPath);
            expect(connections.length).toBeGreaterThan(0);
            expect((await local.db.rpc('stage_entity_discovery_observations',{p_rows:observations})).error).toBeNull();
            expect((await createConnectionRepository(local.db).storeEvidence(connections)).inserted).toBe(connections.length);
            const returned=new Set<string>();
            for(const key of [...new Set(connections.map(row=>row.identityKey))]){
                const identity=identities.find(row=>row.identityKey===key)!;
                const reader=createConnectionRepository(local.db,createEntityEvidenceRepository(local.db));
                let cursor:string|null=null;
                for(let pageNumber=0;pageNumber<10;pageNumber++){
                    const page=await reader.lookupEntityEvidence(identity.canonicalId,50,cursor);
                    page.citations.forEach(citation=>returned.add(citation.connectionId));cursor=page.nextCursor;if(!cursor)break;
                }
            }
            for(const connection of connections)expect(returned.has(connection.id),connection.id).toBe(true);
            vi.stubEnv('ENTITY_DISCOVERY_ENABLED','true');vi.stubEnv('ENTITY_APPOINTMENTS_ENABLED','false');
            h.db=makeSupabase({clientId:'client-A',clients:[{id:'client-A',name:'Local client'}],entities:[],articles:[]}).client;
            h.repository=createEntityEvidenceRepository(local.db);h.requests=[];
            const identity=identities.find(row=>row.name==='ActionSA')!;
            const response=await POST(new NextRequest('https://app.test/api/agent/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({message:`Tell me about ${identity.name}`})}));
            expect(response.status).toBe(200);await response.text();
            const accepted=connections.filter(row=>row.identityKey===identity.identityKey);
            expect(accepted.some(row=>h.requests.at(-1)?.includes(row.sourceRecordId.split(':')[0]))).toBe(true);
            const report={realCorpusRows:sourceRows.length,observations:observations.length,acceptedConnections:connections.length,
                retrievedConnections:connections.filter(row=>returned.has(row.id)).length,sourceClasses:[...new Set(connections.map(row=>row.sourceClass))],finalRequestEvidence:true};
            if(process.env.ENTITY_TEST_REPORT_DIR)writeFileSync(join(process.env.ENTITY_TEST_REPORT_DIR,'party-corpus-acceptance.json'),JSON.stringify(report,null,2)+'\n');
        }finally{rmSync(directory,{recursive:true,force:true});}
    },30000);
    it('refreshes an initialized organization register from bounded source reads and preserves evidence',async()=>{
        const archive=JSON.parse(collection.raw);
        const reads:string[]=[];
        const fetcher:typeof fetch=async input=>{
            const url=String(input);reads.push(url);const capture=archive.captures.find((row:OrganizationCapture)=>row.sourceUrl===url);
            if(!capture){throw new Error('UNEXPECTED_SOURCE');}return new Response((capture.kind==='cipc_record'?'\uFEFF':'')+capture.raw,{headers:{'content-type':'text/html; charset=utf-8'}});
        };
        local.admin("update entity_register_heads set observed_at=now()-interval '2 days' where register_id='za-verified-organizations';");
        const result=await refreshPublishedEntityRegisters(local.db,Date.now()+30000,fetcher);
        expect(result).toEqual([{registerId:'za-verified-organizations',status:'refreshed'}]);expect(reads).toHaveLength(archive.captures.length);
        const stored=JSON.parse(local.admin("select collection->>'raw' from entity_register_versions where id=(select version_id from entity_register_heads where register_id='za-verified-organizations');"));
        const company=stored.captures.find((row:OrganizationCapture)=>row.kind==='cipc_record');
        expect(company.raw.startsWith('\uFEFF')).toBe(true);expect(company.sourceSha256).toBe(sha256('\uFEFF'+archive.captures.find((row:OrganizationCapture)=>row.kind==='cipc_record').raw));
        const identity=identities.find(row=>row.name==='Democratic Alliance')!;
        expect((await createConnectionRepository(local.db,createEntityEvidenceRepository(local.db)).lookupEntityEvidence(identity.canonicalId)).citations.length).toBeGreaterThan(0);
        const version=local.admin("select version_id from entity_register_heads where register_id='za-verified-organizations';");
        local.admin("update entity_register_heads set observed_at=now()-interval '2 days' where register_id='za-verified-organizations';");
        const failed=await refreshPublishedEntityRegisters(local.db,Date.now()+30000,async()=>{throw new Error('unavailable');});
        expect(failed).toEqual([{registerId:'za-verified-organizations',status:'failed'}]);
        expect(local.admin("select version_id from entity_register_heads where register_id='za-verified-organizations';")).toBe(version);
        local.admin("update entity_register_heads set observed_at=now() where register_id='za-verified-organizations';");
    },30000);
});
