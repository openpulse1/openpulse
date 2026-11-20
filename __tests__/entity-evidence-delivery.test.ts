import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { makeSupabase } from './agent-eval/harness';
import { authorityKey, sha256, stableJson, type RegistrySnapshot, type RegisterPolicy } from '@/lib/entities/discovery';
import { loadVerifiedEntityEvidence, type EntityEvidenceRepository, type IdentitySource } from '@/lib/entities/evidence';
import { appendEntityEvidence, loadQueryEntityEvidence, startQueryEntityEvidence } from '@/lib/entities/runtime';
import { estimateTokens } from '@/lib/ai/agent-delivery';
import { buildAuthorityBinding, buildEvidenceConnection } from '@/lib/entities/connections';
import { loadConnectedPassageMentions } from '@/lib/entities/connection-repository';
import { appointmentHarness, appointmentNow } from './fixtures/entity-appointment-proof/harness';
import { tenureHarness } from './fixtures/entity-tenure/cases';
import { ENTITY_ID, identityFixture, sourceFixture } from './fixtures/entity-connections/cases';
import type { QueryIdentitiesReadResult } from '@/lib/entities/repository';
import { PersonReadUnavailableError } from '@/lib/entities/person-readiness';

const h = vi.hoisted(() => ({ db: null as unknown,
  repository: null as unknown as EntityEvidenceRepository & {
    findQueryIdentities: (query: string) => Promise<string[]>;
    prefetchQuery: (query: string, signal?: AbortSignal) => Promise<void>;
    findQueryIdentitiesResult: (query: string) => Promise<QueryIdentitiesReadResult>;
  },
  requests: [] as Array<{ system: string; user: string }> }));
vi.mock('@/lib/entities/repository', async original => ({ ...await original<typeof import('@/lib/entities/repository')>(),
  createEntityEvidenceRepository: () => h.repository }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.db }));
vi.mock('@/lib/auth/get-client', () => ({ getCurrentClientOrThrow: async () => ({ id: 'client-A', userId: 'user-A', plan: 'tier2' }),
  handleAuthError: () => new Response('unauthorized', { status: 401 }) }));
vi.mock('@/lib/redis/paid-usage-guard', () => ({ acquirePaidUsage: async () => ({ ok: true, token: 'test' }), releasePaidUsage: async () => {} }));
vi.mock('@/lib/ai/pulse-provider', () => ({ generatePulseAnswer: async (system: string, user: string) => {
  h.requests.push({ system, user }); return { text: 'Supported answer.', model: 'test', tokensUsed: 1 };
} }));
vi.mock('@/lib/knowledge/search', async original => ({ ...await original<typeof import('@/lib/knowledge/search')>(),
  searchKnowledgeBaseHybrid: async () => ({ results: [], sources: [], vectorAttempted: false, keywordFallbackUsed: false }), searchPmgContent: async () => [] }));
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async (q: string) => q }));
vi.mock('@/lib/ai/agent-data-lifecycle', () => ({ persistGroundedMemories: async () => {} }));
import { POST } from '@/app/api/agent/chat/route';

const name = 'Lindiwe Mokoena';
const linkedText = `${name} spoke in the Provincial Legislature in Western Cape about repairing three pumps.`;
const sourceUrl = 'https://source.test/report';
function span(text: string, value: string) {
  const start = Array.from(text.slice(0, text.indexOf(value))).length;
  return { start, end: start + Array.from(value).length, text: value };
}
function queryMethods(identityKey: string) {
  return {
    findQueryIdentities: vi.fn().mockResolvedValue([identityKey]),
    prefetchQuery: vi.fn().mockResolvedValue(undefined),
    async findQueryIdentitiesResult(query: string): Promise<QueryIdentitiesReadResult> {
      return { identityKeys: await h.repository.findQueryIdentities(query), personDiagnostic: null,
        personReadiness: { state: 'not_requested', revision: null, reason: null } };
    },
  };
}
function repository(): typeof h.repository {
  const timestamp = new Date().toISOString();
  const from = '2026-06-01T00:00:00Z';
  const recordText = `member-1 | ${name} | Member | Provincial Legislature | Western Cape | ${from}`;
  const policy: RegisterPolicy = { registerId: 'test-legislature', origin: 'https://register.test', pathPrefix: '/members',
    parserVersion: 'members-v1', maxAgeDays: 7, allowedTypes: ['person'], enabled: true };
  const snapshot: RegistrySnapshot = { registerId: policy.registerId, sourceUrl: 'https://register.test/members/current',
    sourceSha256: 'a'.repeat(64), retrievedAt: timestamp, asOf: timestamp, parserVersion: policy.parserVersion,
    records: [{ recordId: 'member-1', authorityId: 'member-1', name, type: 'person', recordText,
      nameEvidence: span(recordText, name), authorityIdEvidence: span(recordText, 'member-1'),
      role: { title: 'Member', body: 'Provincial Legislature', jurisdiction: 'Western Cape', validFrom: from, validTo: null,
        titleEvidence: span(recordText, 'Member'), bodyEvidence: span(recordText, 'Provincial Legislature'),
        jurisdictionEvidence: span(recordText, 'Western Cape'), validFromEvidence: span(recordText, from), validToEvidence: null } }] };
  const source: IdentitySource = { snapshot, policy, receipt: { registerId: snapshot.registerId, sourceUrl: snapshot.sourceUrl,
    sourceSha256: snapshot.sourceSha256, snapshotSha256: sha256(stableJson(snapshot)), retrievedAt: timestamp, asOf: timestamp, revoked: false },
    existing: [], recordId: 'member-1' };
  return { ...queryMethods(authorityKey(policy.registerId, 'member-1')),
    loadIdentitySource: vi.fn().mockResolvedValue(source),
    loadIdentitySourcesForName: vi.fn().mockResolvedValue({ complete: true, sources: [source] }),
    loadPassageMentions: vi.fn().mockResolvedValue([{ sourceId: 'report-1', sourceUrl, sourceClass: 'document', page: 7,
      mention: { text: linkedText, contentSha256: sha256(linkedText), name: span(linkedText, name),
        context: { start: 0, end: Array.from(linkedText).length }, publishedAt: timestamp } }]) };
}
async function bundle() {
  const keys = await h.repository.findQueryIdentities('');
  const result = await loadVerifiedEntityEvidence(h.repository, keys[0], Date.now());
  if (!result) throw new Error('FIXTURE_VERIFICATION_FAILED');
  return result;
}
beforeEach(() => {
  h.requests = []; h.repository = repository();
  h.db = makeSupabase({ clientId: 'client-A', clients: [{ id: 'client-A', name: 'Client' }], entities: [], articles: [{
    id: 'article-1', ev: 'retained', title: `${name} discusses the water plan`, content: `${name} said the repairs cost R42 million.`,
    source_name: 'Example News', published_at: new Date().toISOString(), created_at: new Date().toISOString(), url: 'https://news.test/retained',
  }] }).client;
  vi.stubEnv('ENTITY_DISCOVERY_ENABLED', 'true');
  vi.stubGlobal('fetch', () => { throw new Error('UNEXPECTED_NETWORK'); });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('validated entity passages delivered to the answer request', () => {
  it('keeps evidence that finishes during primary retrieval even when total lookup time exceeds 250 ms',async()=>{
    vi.useFakeTimers();
    const original=h.repository.findQueryIdentities;
    h.repository.findQueryIdentities=async(query)=>{await new Promise(resolve=>setTimeout(resolve,8000));return original(query);};
    const task=startQueryEntityEvidence(h.db as Parameters<typeof loadQueryEntityEvidence>[0],name);
    await vi.advanceTimersByTimeAsync(10000);
    expect(await task.collect()).toHaveLength(1);expect(vi.getTimerCount()).toBe(0);vi.useRealTimers();
  });
  it('cancels a still-pending lookup after at most 250 ms of additional waiting',async()=>{
    vi.useFakeTimers();let signal:AbortSignal|undefined;
    Object.assign(h.repository,{prefetchQuery:async(query:string,value:AbortSignal)=>{signal=value;await new Promise((resolve,reject)=>value.addEventListener('abort',()=>reject(new Error('aborted')),{once:true}));}});
    const task=startQueryEntityEvidence(h.db as Parameters<typeof loadQueryEntityEvidence>[0],name);
    await vi.advanceTimersByTimeAsync(800);const result=task.collect();
    await vi.advanceTimersByTimeAsync(250);expect(await result).toEqual([]);expect(signal?.aborted).toBe(true);expect(vi.getTimerCount()).toBe(0);vi.useRealTimers();
  });
  it('withholds optional evidence when synchronous verification exceeds its allowance', async () => {
    vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValueOnce(251);
    expect(await loadQueryEntityEvidence(h.db as Parameters<typeof loadQueryEntityEvidence>[0], name)).toEqual([]);
  });
  it('keeps deadline diagnostics in the result API while the legacy collector withholds optional evidence', async () => {
    vi.useFakeTimers();
    h.repository.prefetchQuery = async (_query, signal) => new Promise((_, reject) => {
      signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    });
    const task = startQueryEntityEvidence(h.db as Parameters<typeof loadQueryEntityEvidence>[0], name);
    const result = task.collectResult();
    await vi.advanceTimersByTimeAsync(250);
    expect(await result).toMatchObject({ bundles: [], personDiagnostic: {
      sqlstate: null, message: 'PERSON_READ_DEADLINE_EXCEEDED', reader: 'loadQueryEntityEvidenceResult',
    }, personReadiness: { state: 'unavailable', reason: 'PERSON_READ_FAILED' } });
    expect(vi.getTimerCount()).toBe(0);
  });
  it('preserves real person read errors and their partial results in the legacy collector', async () => {
    const diagnostic = { sqlstate: '42501', message: 'permission denied', reader: 'find_person_entity_register_names_result' };
    h.repository.findQueryIdentitiesResult = async () => ({ identityKeys: [], personDiagnostic: diagnostic,
      personReadiness: { state: 'unavailable', revision: null, reason: 'PERSON_READ_FAILED', operatorDiagnostic: diagnostic } });
    const result = loadQueryEntityEvidence(h.db as Parameters<typeof loadQueryEntityEvidence>[0], name);
    await expect(result).rejects.toBeInstanceOf(PersonReadUnavailableError);
    // Diagnostics are reduced to an allowlisted code; the driver text never leaves the runtime.
    const safe = { ...diagnostic, message: 'PERSON_READ_FAILED' };
    await expect(result).rejects.toMatchObject({ diagnostic: safe, partialResult: { bundles: [], personDiagnostic: safe } });
  });
  it('contains ordinary optional storage failures only in the legacy collector', async () => {
    h.repository.prefetchQuery = async () => { throw new Error('QUERY_CONTEXT_READ_FAILED'); };
    expect(await loadQueryEntityEvidence(h.db as Parameters<typeof loadQueryEntityEvidence>[0], name)).toEqual([]);
    await expect(startQueryEntityEvidence(h.db as Parameters<typeof loadQueryEntityEvidence>[0], name).collectResult())
      .rejects.toThrow('QUERY_CONTEXT_READ_FAILED');
  });
  it('delivers the accepted text, original page, date and source class with its profile', async () => {
    const result = appendEntityEvidence('existing evidence', 'question', [await bundle()], 4000);
    expect(result.startsWith('existing evidence')).toBe(true);
    expect(result).toContain(linkedText);
    expect(result).toContain(sourceUrl);
    expect(result).toContain('"physicalPage":7');
    expect(result).toContain('"sourceClass":"document"');
    expect(result).toContain('"publishedAt":');
    expect(result).toContain('OFFICIAL DIRECTORY OBSERVATION');
  });
  it('document requests retain cited documents but exclude directory and news material', async () => {
    const evidence = await bundle();
    evidence.passages.push({ ...evidence.passages[0], sourceClass: 'news', text: 'Unrelated news passage.' });
    const result = appendEntityEvidence('existing', 'question', [evidence], 4000, true);
    expect(result).toContain(linkedText);
    expect(result).not.toContain('OFFICIAL DIRECTORY OBSERVATION');
    expect(result).not.toContain('Unrelated news passage.');
  });
  it('never delivers passages for an undated profile', async () => {
    const evidence = await bundle(); evidence.profile.role = null;
    expect(appendEntityEvidence('existing', 'question', [evidence], 4000)).not.toContain(linkedText);
  });
  it('does not partially deliver an oversized passage or remove the existing context', async () => {
    const evidence = await bundle(); evidence.passages[0].text = linkedText + 'x'.repeat(20000);
    const result = appendEntityEvidence('existing evidence', 'retained question and history', [evidence], 1000);
    expect(result.startsWith('existing evidence')).toBe(true);
    expect(result).toContain('OFFICIAL DIRECTORY OBSERVATION');
    expect(result).not.toContain(linkedText);
    expect(estimateTokens(result) + estimateTokens('retained question and history')).toBeLessThanOrEqual(1000);
  });
  it('can include a smaller later passage when the earlier passage does not fit', async () => {
    const evidence = await bundle();
    evidence.passages = [{ ...evidence.passages[0], text: 'x'.repeat(20000) }, evidence.passages[0]];
    const result = appendEntityEvidence('existing', 'question', [evidence], 1000);
    expect(result).toContain(linkedText);
    expect(result).not.toContain('x'.repeat(100));
  });
  it('withholds source text when the identity has been revoked', async () => {
    const source = await h.repository.loadIdentitySource('a'.repeat(64)); source!.receipt.revoked = true;
    const keys = await h.repository.findQueryIdentities('');
    expect(await loadVerifiedEntityEvidence(h.repository, keys[0], Date.now())).toBeNull();
    expect(h.repository.loadPassageMentions).not.toHaveBeenCalled();
  });
  it('delivers connected evidence through the real chat route and final provider request', async () => {
    const response = await POST(new NextRequest('https://app.test/api/agent/chat', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: `Tell me about ${name} and the water plan`,
        conversation_history: [{ role: 'user', content: 'Earlier we discussed water.' }] }) }));
    await response.text();
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0].system).toContain(linkedText);
    expect(h.requests[0].system).toContain(sourceUrl);
    expect(h.requests[0].system).toContain('"physicalPage":7');
    expect(h.requests[0].system).toContain('R42 million');
    expect(h.requests[0].user).toContain('Earlier we discussed water.');
  });
  it('delivers a real official appointment through the chat route without a manufactured tenure', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(appointmentNow);
    vi.stubEnv('ENTITY_APPOINTMENTS_ENABLED', 'true');
    const fixture = appointmentHarness('godongwana');
    const actual = await vi.importActual<typeof import('@/lib/entities/repository')>('@/lib/entities/repository');
    h.repository = actual.createEntityEvidenceRepository(fixture.db);
    const response = await POST(new NextRequest('https://app.test/api/agent/chat', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'When was Enoch Godongwana appointed Minister of Finance?' }) }));
    expect(response.status).toBe(200); await response.text();
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0].system).toContain(fixture.proof.evidence[0].sourceText);
    expect(h.requests[0].system).toContain(fixture.proof.evidence[0].sourceUrl);
    expect(h.requests[0].system).toContain('"effectiveDate":"2024-07-03"');
    expect(h.requests[0].system).toContain('does not establish continuous or current tenure');
    expect(h.requests[0].system).not.toContain('ENTITY_MENTION_EVIDENCE');
  });
  it('delivers a strictly bounded historical observation through the final chat request', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(appointmentNow);
    vi.stubEnv('ENTITY_APPOINTMENTS_ENABLED', 'true'); vi.stubEnv('ENTITY_TENURE_EVIDENCE_ENABLED', 'true');
    const fixture = tenureHarness();
    const actual = await vi.importActual<typeof import('@/lib/entities/repository')>('@/lib/entities/repository');
    h.repository = actual.createEntityEvidenceRepository(fixture.db);
    const response = await POST(new NextRequest('https://app.test/api/agent/chat', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'What did Enoch Godongwana say in 2023?' }) }));
    expect(response.status).toBe(200); await response.text();
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0].system).toContain(fixture.passage);
    expect(h.requests[0].system).toContain('"evidenceKind":"bounded_tenure_mention"');
    expect(h.requests[0].system).toContain(fixture.proof.evidence[0].sourceText);
    expect(h.requests[0].system).toContain('"physicalPageEnd":8');
  });
  it('reads stored connections into the final request and withdraws changed source text', async () => {
    const now = Date.now();
    const identity = identityFixture(now, '42', 'Gauteng', name);
    const binding = buildAuthorityBinding(identity, ENTITY_ID, now);
    const source = sourceFixture('knowledge_chunks', now, 1, 1399, name);
    const connection = buildEvidenceConnection(source.observation, binding.identityKey, [identity], now);
    let current = source.row;
    let sourceReads = 0;
    const transport: typeof fetch = async input => {
      const url = new URL(String(input));
      let data: unknown;
      if (url.pathname.endsWith('/entity_authority_bindings')) data = [{ body: binding }];
      else if (url.pathname.endsWith('/rpc/lookup_nonperson_entity_evidence')) data = [{
        id: connection.id, body: connection, payload: source.observation, published_at: connection.publishedAt,
      }];
      else if (url.pathname.endsWith('/rpc/lookup_person_entity_evidence_result')) data = {
        rows: [], readiness: { state: 'not_requested', revision: null, reason: null }, diagnostic: null,
      };
      else if (url.pathname.endsWith('/knowledge_chunks')) { sourceReads++; data = [current]; }
      else throw new Error('UNEXPECTED_CONNECTION_REQUEST');
      return Response.json(data);
    };
    const db = createClient('https://database.test', 'fixture', { global: { fetch: transport }, auth: { persistSession: false } });
    h.repository = {
      ...queryMethods(binding.identityKey),
      loadIdentitySource: vi.fn().mockResolvedValue(identity),
      loadIdentitySourcesForName: vi.fn().mockResolvedValue({ complete: true, sources: [identity] }),
      loadPassageMentions: (key, limit, signal) => loadConnectedPassageMentions(db, h.repository, key, ENTITY_ID, limit, signal),
    };
    const chat = async () => {
      const response = await POST(new NextRequest('https://app.test/api/agent/chat', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: `Tell me about ${name} and the water plan`,
          conversation_history: [{ role: 'user', content: 'Earlier we discussed water.' }] }) }));
      expect(response.status).toBe(200);
      await response.text();
    };
    await chat();
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0].system).toContain(source.observation.text);
    expect(h.requests[0].system).toContain('"sourceId":"' + source.row.id + '"');
    expect(h.requests[0].system).toContain('"physicalPage":7');
    expect(h.requests[0].system).toContain('"physicalPageEnd":8');
    expect(h.requests[0].system).toContain(source.source.sourceUrl);
    expect(h.requests[0].system).toContain('R42 million');
    expect(h.requests[0].user).toContain('Earlier we discussed water.');
    current = { ...source.row, content: 'The earlier identification was corrected.' };
    await chat();
    expect(h.requests).toHaveLength(2);
    expect(h.requests[1].system).not.toContain(source.observation.text);
    expect(h.requests[1].system).not.toContain('repairing three pumps');
    expect(h.requests[1].system).toContain('R42 million');
    expect(sourceReads).toBe(2);
  });
});
