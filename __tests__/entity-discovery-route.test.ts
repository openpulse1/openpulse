import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { makeSupabase } from './agent-eval/harness';
import { parseParliamentMembers, type RegisterCollection } from '@/lib/entities/connectors/parliament';
import { authorityKey } from '@/lib/entities/discovery';
import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';

const h = vi.hoisted(() => ({ db: null as unknown, denied: false, captured: [] as Array<{ system: string; user: string }>, requests: 0 }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.db }));
vi.mock('@/lib/auth/get-client', () => ({
  getCurrentClientOrThrow: async () => {
    if (h.denied) throw new Error('denied');
    return { id: 'client-A', userId: 'user-A', plan: 'tier2' };
  },
  handleAuthError: () => new Response('unauthorized', { status: 401 }),
}));
vi.mock('@/lib/redis/paid-usage-guard', () => ({ acquirePaidUsage: async () => ({ ok: true, token: 'test' }), releasePaidUsage: async () => {} }));
vi.mock('@/lib/ai/pulse-provider', () => ({ generatePulseAnswer: async (system: string, user: string) => {
  h.captured.push({ system, user }); return { text: 'Supported answer.', model: 'test', tokensUsed: 1 };
} }));
vi.mock('@/lib/knowledge/search', async original => ({ ...await original<typeof import('@/lib/knowledge/search')>(),
  searchKnowledgeBaseHybrid: async () => ({ results: [], sources: [], vectorAttempted: false, keywordFallbackUsed: false }), searchPmgContent: async () => [] }));
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async (q: string) => q }));
vi.mock('@/lib/ai/agent-data-lifecycle', () => ({ persistGroundedMemories: async () => {} }));
import { POST } from '@/app/api/agent/chat/route';
import { GET } from '@/app/api/entities/discovery/route';

function collection(names = ['Lindiwe Mokoena']): RegisterCollection {
  const members = JSON.stringify({ 'a-d': names.map((full_name, i) => ({ id: i + 1, full_name, party: 'Example Party', province: 'Gauteng', national: 0 })) }).replaceAll('"', '&quot;');
  return parseParliamentMembers(`<h1>All Members</h1><group-details members="${members}" member-count="${names.length}"></group-details>`, new Date().toISOString());
}
function install(source = collection(), fail = false, failHeads = false) {
  const transport: typeof fetch = async (input, init) => {
    h.requests++;
    if (fail) return new Response('{}', { status: 503 });
    const url = new URL(String(input));
    let data: unknown;
    if (url.pathname.endsWith('/rpc/load_entity_query_context_v2')) {
      const args = JSON.parse(String(init?.body));
      const matches = source.snapshot.records.filter(record => args.p_names.includes(normalizeEntityName(record.name)));
      const version = source.receipt.snapshotSha256;
      data = { version: 'entity-query-context-v1', observedAt: new Date().toISOString(),
        personReadiness: { state: 'not_requested', revision: null, reason: null },
        references: matches.length ? source.snapshot.records.map(record => ({
          identity_key: authorityKey(source.snapshot.registerId, record.authorityId), record_id: record.recordId,
          normalized_name: normalizeEntityName(record.name), version_id: version, register_id: source.snapshot.registerId,
        })) : [],
        heads: matches.length ? [{ register_id: source.snapshot.registerId, version_id: version, revoked: false }] : [],
        archives: matches.length && !args.p_archive_versions.includes(version) ? [{ id: version, collection: source }] : [],
        canonicals: matches.map(record => ({ identityKey: authorityKey(source.snapshot.registerId, record.authorityId), rows: [] })),
        bindings: [], evidence: [], sources: [] };
    } else if (url.pathname.endsWith('/rpc/search_person_entity_directory_result') || url.pathname.endsWith('/rpc/find_person_entity_register_names_result')) {
      data = { rows: [], readiness: { state: 'not_requested', revision: null, reason: null }, diagnostic: null };
    } else if (url.pathname.endsWith('/rpc/search_nonperson_entity_directory')) {
      const args = JSON.parse(String(init?.body));
      data = source.snapshot.records.filter(record => args.p_words.every((word: string) => normalizeEntityName(record.name).split(' ').includes(word)))
        .map(record => ({ identity_key: authorityKey(source.snapshot.registerId, record.authorityId), record_id: record.recordId,
          normalized_name: normalizeEntityName(record.name), version_id: source.receipt.snapshotSha256 }));
    } else if (url.pathname.endsWith('/rpc/find_nonperson_entity_register_names')) {
      const args = JSON.parse(String(init?.body));
      data = source.snapshot.records.filter(record => args.p_names.includes(normalizeEntityName(record.name)) || args.p_identity === authorityKey(source.snapshot.registerId, record.authorityId))
        .map(record => ({ identity_key: authorityKey(source.snapshot.registerId, record.authorityId), record_id: record.recordId,
          normalized_name: normalizeEntityName(record.name), version_id: source.receipt.snapshotSha256 }));
    } else if (url.pathname.endsWith('/entity_register_versions')) {
      data = url.searchParams.get('select') === 'register_id' ? { register_id: source.snapshot.registerId } : { collection: source };
    }
    else if (url.pathname.endsWith('/entity_register_heads')) {
      if (failHeads) return Response.json({ message: 'unavailable' }, { status: 503 });
      data = [];
    }
    else if (url.pathname.endsWith('/rpc/find_entity_canonical_identities')) data = [];
    else if (url.pathname.endsWith('/entity_discovery_observations')) data = [];
    else throw new Error('UNEXPECTED_ENTITY_REQUEST');
    return new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
  };
  const evidenceDb = createClient('https://database.test', 'test-key', { global: { fetch: transport }, auth: { persistSession: false } });
  const { client } = makeSupabase({ clientId: 'client-A', clients: [{ id: 'client-A', name: 'Client' }], entities: [], articles: [{
    id: 'article-1', ev: 'retained', title: 'Lindiwe Mokoena discusses the water plan', content: 'Lindiwe Mokoena said the water repairs cost R42 million.',
    source_name: 'Example News', published_at: new Date().toISOString(), created_at: new Date().toISOString(), url: 'https://news.test/retained',
  }] });
  h.db = { ...client, from: (table: string) => table.startsWith('entity_register_') || table === 'entity_discovery_observations' ? evidenceDb.from(table) : client.from(table), rpc: evidenceDb.rpc.bind(evidenceDb) };
}
async function chat(message = 'Tell me about Lindiwe Mokoena and the water plan', extra = {}) {
  const response = await POST(new NextRequest('https://app.test/api/agent/chat', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message, conversation_history: [{ role: 'user', content: 'Earlier we discussed water.' }], ...extra }) }));
  await response.text();
  return response;
}
beforeEach(() => {
  h.captured = []; h.requests = 0; h.denied = false;
  vi.stubEnv('ENTITY_DISCOVERY_ENABLED', 'true');
  vi.stubGlobal('fetch', () => { throw new Error('UNEXPECTED_NETWORK'); });
  install();
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('entity evidence through real authenticated consumers', () => {
  it('delivers archived source evidence and keeps the original untagged passage and history', async () => {
    await chat();
    expect(h.captured).toHaveLength(1);
    expect(h.captured[0].system).toContain('OFFICIAL DIRECTORY OBSERVATION');
    expect(h.captured[0].system).toContain('party: Example Party');
    expect(h.captured[0].system).toContain('R42 million');
    expect(h.captured[0].system).toContain('https://news.test/retained');
    expect(h.captured[0].user).toContain('Earlier we discussed water.');
  });
  it('returns the same original evidence when enrichment storage fails', async () => {
    install(collection(), true); await chat();
    expect(h.captured[0].system).toContain('R42 million');
    expect(h.captured[0].system).not.toContain('OFFICIAL DIRECTORY OBSERVATION');
  });
  it('does not publish ambiguous directory matches', async () => {
    install(collection(['Lindiwe Mokoena', 'Lindiwe Mokoena'])); await chat();
    expect(h.captured[0].system).not.toContain('OFFICIAL DIRECTORY OBSERVATION');
    expect(h.captured[0].system).toContain('R42 million');
  });
  it('keeps a document-only question free of directory evidence', async () => {
    await chat('What does the ANC manifesto say about Lindiwe Mokoena?');
    expect(h.captured[0].system).not.toContain('OFFICIAL DIRECTORY OBSERVATION');
  });
  it('shares the verified source record with the app endpoint', async () => {
    const response = await GET(new NextRequest('https://app.test/api/entities/discovery?q=Lindiwe%20Mokoena'));
    const rows = await response.json();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'Lindiwe Mokoena', role: null });
    expect(rows[0]).not.toHaveProperty('confidence');
    expect(rows[0]).not.toHaveProperty('candidates');
  });
  it('browses shorter name components while returning the full source identity', async () => {
    install(collection(['Lindiwe Patricia Mokoena']));
    const response = await GET(new NextRequest('https://app.test/api/entities/discovery?mode=directory&q=Lindiwe%20Mokoena'));
    expect(await response.json()).toEqual([expect.objectContaining({ name: 'Lindiwe Patricia Mokoena', role: null })]);
    await chat();
    expect(h.captured[0].system).not.toContain('OFFICIAL DIRECTORY OBSERVATION');
  });
  it('uses three directory reads for a miss and shares version reads across matching records', async () => {
    install(collection(['Lindiwe Patricia Mokoena', 'Lindiwe Alice Mokoena']));
    const query = async (name: string) => (await GET(new NextRequest('https://app.test/api/entities/discovery?mode=directory&q=' + name))).json();
    expect(await query('Missing')).toEqual([]);
    expect(h.requests).toBe(3);
    h.requests = 0;
    expect(await query('Lindiwe')).toHaveLength(2);
    expect(h.requests).toBe(7);
  });
  it('keeps an independently verified record when the institution heads read fails', async () => {
    install(collection(), false, true);
    const response = await GET(new NextRequest('https://app.test/api/entities/discovery?mode=directory&q=Lindiwe'));
    expect(response.headers.get('X-Directory-Status')).toBe('incomplete');
    expect(await response.json()).toEqual([expect.objectContaining({ name: 'Lindiwe Mokoena' })]);
  });
  it('rejects unauthenticated calls before any entity access or generation', async () => {
    h.denied = true;
    expect((await chat()).status).toBe(401);
    expect((await GET(new NextRequest('https://app.test/api/entities/discovery?q=Lindiwe'))).status).toBe(401);
    expect(h.requests).toBe(0); expect(h.captured).toEqual([]);
  });
  it('does no enrichment access when disabled', async () => {
    vi.stubEnv('ENTITY_DISCOVERY_ENABLED', 'false'); await chat();
    expect(h.requests).toBe(0); expect(h.captured[0].system).toContain('R42 million');
  });
});
