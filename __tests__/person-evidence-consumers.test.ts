import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { makeSupabase } from './agent-eval/harness';
import { authorityKey, sha256, stableJson, type RegistrySnapshot, type RegisterPolicy } from '@/lib/entities/discovery';
import type { EntityEvidenceRepository, IdentitySource } from '@/lib/entities/evidence';
import type { DirectoryProfilesReadResult, QueryIdentitiesReadResult } from '@/lib/entities/repository';
import { projectIdentitySource } from '@/lib/entities/identity-source';
import { PersonReadUnavailableError, personReadFailure, logPersonReadiness, personDiagnosticFromError,
  personFailureCode } from '@/lib/entities/person-readiness';
import { startQueryEntityEvidence } from '@/lib/entities/runtime';

// Offline: every repository read is a local mock, the answer provider is intercepted and fetch throws.
const h = vi.hoisted(() => ({ db: null as unknown, repository: null as unknown,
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
import { GET } from '@/app/api/entities/discovery/route';

const PRIVATE_TEXT = 'Jane Citizen 0821234567';
const institution = 'Western Cape Water Board';
const recordText = `board-1 | ${institution} | statutory water board`;
const FALLBACK = "I'm having trouble accessing the data right now.";
const policy: RegisterPolicy = { registerId: 'test-institutions', origin: 'https://register.test', pathPrefix: '/boards',
  parserVersion: 'boards-v1', maxAgeDays: 7, allowedTypes: ['organization'], enabled: true };
const institutionKey = authorityKey(policy.registerId, 'board-1');
const personKey = 'c'.repeat(64);

function span(text: string, value: string) {
  const start = Array.from(text.slice(0, text.indexOf(value))).length;
  return { start, end: start + Array.from(value).length, text: value };
}
function institutionSource(): IdentitySource {
  const timestamp = new Date().toISOString();
  const snapshot: RegistrySnapshot = { registerId: policy.registerId, sourceUrl: 'https://register.test/boards/current',
    sourceSha256: 'a'.repeat(64), retrievedAt: timestamp, asOf: timestamp, parserVersion: policy.parserVersion,
    records: [{ recordId: 'board-1', authorityId: 'board-1', name: institution, type: 'organization', recordText,
      nameEvidence: span(recordText, institution), authorityIdEvidence: span(recordText, 'board-1'), role: null }] };
  return { snapshot, policy, receipt: { registerId: snapshot.registerId, sourceUrl: snapshot.sourceUrl,
    sourceSha256: snapshot.sourceSha256, snapshotSha256: sha256(stableJson(snapshot)), retrievedAt: timestamp, asOf: timestamp, revoked: false },
    existing: [], recordId: 'board-1' };
}
const rawDiagnostic = { sqlstate: '42501', message: PRIVATE_TEXT, reader: 'lookup_person_entity_evidence_result' };

/** The institution reads; the person read fails with driver text that resembles personal data. */
function mixedRepository(mode: 'result' | 'thrown') {
  const source = institutionSource();
  return {
    prefetchQuery: vi.fn().mockResolvedValue(undefined),
    findQueryIdentities: vi.fn().mockResolvedValue([institutionKey, personKey]),
    async findQueryIdentitiesResult(): Promise<QueryIdentitiesReadResult> {
      // 'result' delivers the raw diagnostic in the result object, bypassing every schema.
      return mode === 'result'
        ? { identityKeys: [institutionKey], personDiagnostic: rawDiagnostic,
          personReadiness: { state: 'unavailable', revision: null, reason: 'PERSON_READ_FAILED',
            operatorDiagnostic: { sqlstate: '42501', message: PRIVATE_TEXT } } }
        : { identityKeys: [institutionKey, personKey], personDiagnostic: null,
          personReadiness: { state: 'not_requested', revision: null, reason: null } };
    },
    loadIdentitySource: vi.fn(async (key: string) => {
      if (key === personKey) throw new PersonReadUnavailableError(personDiagnosticFromError(
        Object.assign(new Error('PERSON_LOOKUP_FAILED'), { cause: { code: 'XX000', message: PRIVATE_TEXT } }),
        'lookup_person_entity_evidence_result'), { source: null });
      return key === institutionKey ? source : null;
    }),
    loadIdentitySourcesForName: vi.fn().mockResolvedValue({ complete: true, sources: [source] }),
    loadPassageMentions: vi.fn().mockResolvedValue([]),
    searchDirectoryProfilesResult: vi.fn(async (): Promise<DirectoryProfilesReadResult> => {
      const profile = projectIdentitySource(source, Date.now());
      if (!profile) throw new Error('FIXTURE_PROJECTION_FAILED');
      if (mode === 'thrown') throw new PersonReadUnavailableError(rawDiagnostic,
        { profiles: [profile], personDiagnostic: rawDiagnostic, personReadiness: { state: 'not_requested', revision: null, reason: null } });
      return { profiles: [profile], personDiagnostic: rawDiagnostic, personReadiness: { state: 'unavailable', revision: null,
        reason: 'PERSON_READ_FAILED', operatorDiagnostic: { sqlstate: '42501', message: PRIVATE_TEXT } } };
    }),
  } as unknown as EntityEvidenceRepository;
}

function consoleSpies() {
  return (['log', 'info', 'warn', 'error', 'debug'] as const).map(method => vi.spyOn(console, method).mockImplementation(() => {}));
}
function logged(spies: ReturnType<typeof consoleSpies>): string {
  return JSON.stringify(spies.flatMap(spy => spy.mock.calls));
}
async function chat(message = `What is the ${institution} doing about the drought?`) {
  const response = await POST(new NextRequest('https://app.test/api/agent/chat', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message }) }));
  return { response, body: await response.text() };
}

beforeEach(() => {
  h.requests = [];
  h.db = makeSupabase({ clientId: 'client-A', clients: [{ id: 'client-A', name: 'Client' }], entities: [], articles: [{
    id: 'article-1', ev: 'retained', title: `${institution} restricts water use`, content: `The ${institution} said dam levels fell to 31 percent.`,
    source_name: 'Example News', published_at: new Date().toISOString(), created_at: new Date().toISOString(), url: 'https://news.test/retained',
  }] }).client;
  vi.stubEnv('ENTITY_DISCOVERY_ENABLED', 'true');
  vi.stubGlobal('fetch', () => { throw new Error('UNEXPECTED_NETWORK'); });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('person-read failures at the consumers', () => {
  it.each(['result', 'thrown'] as const)('answers with the institution evidence and a person-unavailable status (%s failure)', async mode => {
    h.repository = mixedRepository(mode);
    const spies = consoleSpies();
    const { response, body } = await chat();
    expect(response.status).toBe(200);
    expect(body).toContain('Supported answer.');
    expect(body).not.toContain(FALLBACK);
    expect(h.requests).toHaveLength(1);
    const { system } = h.requests[0];
    expect(system).toContain('OFFICIAL DIRECTORY OBSERVATION');
    expect(system).toContain(recordText);
    expect(system).toContain('dam levels fell to 31 percent');
    expect(system).toContain('PERSON EVIDENCE STATUS');
    expect(system).toContain('Verified person records could not be read for this request.');
    const telemetry = logged(spies);
    expect(telemetry).toContain('person_evidence_unavailable');
    expect(telemetry).toContain('"entity_evidence_status":"person_evidence_unavailable"');
    for (const text of [system, body, telemetry]) {
      expect(text).not.toContain('Jane Citizen'); expect(text).not.toContain('0821234567');
    }
  });

  it('keeps the original context and adds no status when nothing failed', async () => {
    h.repository = { ...mixedRepository('result') as object,
      findQueryIdentitiesResult: async () => ({ identityKeys: [institutionKey], personDiagnostic: null,
        personReadiness: { state: 'not_requested', revision: null, reason: null } }) } as unknown as EntityEvidenceRepository;
    consoleSpies();
    await chat();
    expect(h.requests[0].system).toContain(recordText);
    expect(h.requests[0].system).not.toContain('PERSON EVIDENCE STATUS');
  });

  it('keeps the original context silently when optional enrichment storage fails', async () => {
    h.repository = { ...mixedRepository('result') as object,
      prefetchQuery: async () => { throw new Error('QUERY_CONTEXT_READ_FAILED'); } } as unknown as EntityEvidenceRepository;
    consoleSpies();
    const { body } = await chat();
    expect(body).not.toContain(FALLBACK);
    expect(h.requests[0].system).toContain('dam levels fell to 31 percent');
    expect(h.requests[0].system).not.toContain('OFFICIAL DIRECTORY OBSERVATION');
    expect(h.requests[0].system).not.toContain('PERSON EVIDENCE STATUS');
  });

  it('reports the status with a code-only diagnostic from the result interface', async () => {
    h.repository = mixedRepository('thrown');
    const result = await startQueryEntityEvidence(h.db as never, institution).collectForConsumer();
    expect(result.status).toBe('person_evidence_unavailable');
    expect(result.bundles.map(bundle => bundle.profile.identityKey)).toEqual([institutionKey]);
    expect(result.personDiagnostic).toMatchObject({ sqlstate: 'XX000', message: 'PERSON_READ_FAILED',
      reader: 'lookup_person_entity_evidence_result', correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/u) });
  });

  it.each([['query', ''], ['directory', '&mode=directory']])('returns partial %s results with a person status header', async (_mode, suffix) => {
    for (const failure of ['result', 'thrown'] as const) {
      h.repository = mixedRepository(failure);
      const spies = consoleSpies();
      const response = await GET(new NextRequest(`https://app.test/api/entities/discovery?q=${encodeURIComponent(institution)}${suffix}`));
      expect(response.status).toBe(200);
      expect(response.headers.get('X-Person-Evidence-Status')).toBe('unavailable');
      const body = await response.text();
      expect(JSON.parse(body)).toEqual([expect.objectContaining({ identityKey: institutionKey, name: institution, sourceRecord: recordText })]);
      const telemetry = logged(spies);
      expect(telemetry).toContain('person_evidence_unavailable');
      for (const text of [body, telemetry, JSON.stringify([...response.headers])]) {
        expect(text).not.toContain('Jane Citizen'); expect(text).not.toContain('0821234567');
      }
      spies.forEach(spy => spy.mockRestore());
    }
  });

  it('allows a cold directory read past one second and reports a stall at three seconds', async () => {
    vi.useFakeTimers();
    try {
      const request = () => GET(new NextRequest('https://app.test/api/entities/discovery?mode=directory&q=Example'));
      const result = { profiles: [], personDiagnostic: null, personReadiness: { state: 'not_requested', revision: null, reason: null } };
      h.repository = { searchDirectoryProfilesResult: () => new Promise(resolve => setTimeout(() => resolve(result), 1200)) };
      const cold = request();
      await vi.advanceTimersByTimeAsync(1200);
      expect((await cold).headers.get('X-Person-Evidence-Status')).toBeNull();
      h.repository = { searchDirectoryProfilesResult: () => new Promise(() => {}) };
      const stalled = request();
      await vi.advanceTimersByTimeAsync(3000);
      expect((await stalled).headers.get('X-Person-Evidence-Status')).toBe('unavailable');
    } finally { vi.useRealTimers(); }
  });

  it('propagates a disconnected directory request to the in-flight reader', async () => {
    const controller = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const spies = consoleSpies();
    h.repository = { searchDirectoryProfilesResult: (_query: string, _now: number, signal: AbortSignal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        started();
      }) };
    const work = GET(new NextRequest('https://app.test/api/entities/discovery?mode=directory&q=Example', { signal: controller.signal }));
    await ready;
    controller.abort();
    const response = await work;
    expect(response.status).toBe(499);
    expect(await response.text()).toBe('');
    expect(console.warn).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
    spies.forEach(spy => spy.mockRestore());
  });

  it('returns no status header when every person read succeeds', async () => {
    h.repository = { ...mixedRepository('result') as object,
      searchDirectoryProfilesResult: async () => ({ profiles: [projectIdentitySource(institutionSource(), Date.now())],
        personDiagnostic: null, personReadiness: { state: 'not_requested', revision: null, reason: null } }) } as unknown as EntityEvidenceRepository;
    const response = await GET(new NextRequest(`https://app.test/api/entities/discovery?mode=directory&q=${encodeURIComponent(institution)}`));
    expect(response.headers.get('X-Person-Evidence-Status')).toBeNull();
    expect(await response.json()).toHaveLength(1);
  });
});

describe('person-read diagnostics never retain free text', () => {
  it('reduces driver and exception text to an allowlisted code with SQLSTATE and a correlation id', () => {
    const fromCause = personReadFailure(new Error('WRAPPED', { cause: { code: '42501', message: PRIVATE_TEXT } }));
    expect(fromCause).toMatchObject({ state: 'unavailable', operatorDiagnostic: { sqlstate: '42501', message: 'PERSON_READ_FAILED',
      correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/u) } });
    expect(personReadFailure(new Error(PRIVATE_TEXT))).toMatchObject({ operatorDiagnostic: { sqlstate: null, message: 'PERSON_READ_FAILED' } });
    const error = new PersonReadUnavailableError({ sqlstate: 'XX000', message: PRIVATE_TEXT, reader: 'reader' }, null);
    expect(error.diagnostic).toEqual({ sqlstate: 'XX000', message: 'PERSON_READ_FAILED', reader: 'reader' });
    for (const value of [fromCause, error.diagnostic, error.message]) expect(JSON.stringify(value)).not.toContain('Jane');
  });

  it('keeps only known codes and validated identity or receipt hashes', () => {
    const hash = 'd'.repeat(64);
    expect(personFailureCode('PERSON_QUERY_CONTEXT_LIMIT')).toBe('PERSON_QUERY_CONTEXT_LIMIT');
    expect(personFailureCode(`PERSON_LEGACY_RECONCILIATION_REQUIRED: identity ${hash}`)).toBe(`PERSON_LEGACY_RECONCILIATION_REQUIRED: identity ${hash}`);
    expect(personFailureCode(`PERSON_RECEIPT_MANIFEST_INVALID: receipt ${hash}`)).toBe(`PERSON_RECEIPT_MANIFEST_INVALID: receipt ${hash}`);
    expect(personFailureCode(`PERSON_IDENTITY_PUBLICATION_MISMATCH:${hash}`)).toBe(`PERSON_IDENTITY_PUBLICATION_MISMATCH:${hash}`);
    // The set is finite: a code-shaped string that is not a known code, trailing text after a known code,
    // or a hash on a code that never carries one, all become PERSON_READ_FAILED.
    for (const text of [PRIVATE_TEXT, 'permission denied for table entities', 'ECONNRESET', '', `PERSON_X ${PRIVATE_TEXT}`, 'A'.repeat(300),
      'JANE_CITIZEN_0821234567', `PERSON_READ_INCOMPLETE: ${PRIVATE_TEXT}`, `JANE_CITIZEN: identity ${hash}`,
      `PERSON_QUERY_CONTEXT_LIMIT:${hash}`, `PERSON_RECEIPT_MANIFEST_INVALID: identity ${hash}`,
      `PERSON_LEGACY_RECONCILIATION_REQUIRED: receipt ${hash}`, `PERSON_LEGACY_RECONCILIATION_REQUIRED: identity ${hash.slice(1)}`]) {
      expect(personFailureCode(text)).toBe('PERSON_READ_FAILED');
    }
    expect(personFailureCode(undefined)).toBe('PERSON_READ_FAILED');
  });

  it('logs readiness without free text even when a readiness value was built outside the schema', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    logPersonReadiness({ state: 'unavailable', revision: null, reason: 'PERSON_READ_FAILED',
      operatorDiagnostic: { sqlstate: '42501', message: PRIVATE_TEXT } }, 'test');
    logPersonReadiness({ state: 'ready', revision: { publicationHash: 'e'.repeat(64) } as never, reason: null, acceptedCount: 0,
      hydrationDiagnostics: [{ identityKey: 'f'.repeat(64), canonicalId: null, publicationHash: null,
        reason: 'PERSON_IDENTITY_PUBLICATION_MISMATCH', sqlstate: 'XX000', message: PRIVATE_TEXT }],
      hydrationDiagnosticCount: 1, nextHydrationDiagnosticCursor: null }, 'test');
    const output = JSON.stringify(warn.mock.calls);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(output).toContain('PERSON_READ_FAILED'); expect(output).toContain('42501');
    expect(output).not.toContain('Jane'); expect(output).not.toContain('0821234567');
  });
});
