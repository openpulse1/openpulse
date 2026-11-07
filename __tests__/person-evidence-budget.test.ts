import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { EntityEvidenceBundle } from '@/lib/entities/evidence';
import type { QueryEntityEvidenceForConsumer } from '@/lib/entities/runtime';

// Offline: the base prompt builder fills the whole input budget, the entity collector reports a
// person-read failure with one usable institution bundle, and the answer provider is intercepted.
const BUDGET = 14_000;
const h = vi.hoisted(() => ({ requests: [] as Array<{ system: string; user: string }>,
  entity: null as unknown as QueryEntityEvidenceForConsumer }));

vi.mock('@/lib/auth/get-client', () => ({
  getCurrentClientOrThrow: async () => ({ id: 'client-A', userId: 'user-A', name: 'Alpha', email: 'a@example.test',
    plan: 'tier2', entity_limit: 20, is_active: true, status: 'approved' }),
  handleAuthError: () => new Response('unauthorized', { status: 401 }),
}));
vi.mock('@/lib/redis/paid-usage-guard', () => ({ acquirePaidUsage: async () => ({ ok: true, token: 'lease-1' }), releasePaidUsage: async () => {} }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => null }));
vi.mock('@/lib/ai/agent-context', () => ({
  buildAgentContext: async () => ({ is_document_grounded_query: false, has_knowledge_base_evidence: false, knowledge_chunks: [] }),
  loadClientMemory: async () => '',
  loadAgentSession: async () => ({ messages: [], unavailable: false }),
  appendAgentSession: async () => ({ ok: true, stored: 2, created: true, duplicate: false }),
  updateClientPreferences: async () => undefined,
  asksForOnePosition: () => false,
}));
vi.mock('@/lib/ai/agent-prompt', () => ({
  // Fills every character the route says is free, as a builder trimming to the ceiling would.
  buildSystemPrompt: (_context: unknown, _articles: unknown, _type: unknown, extraInputChars: number) =>
    'S'.repeat(Math.max(0, BUDGET * 4 - extraInputChars - 64)),
  wrapUntrustedContext: (label: string, body: string) => `\n[${label}]\n${body}`,
  FINAL_INPUT_TOKEN_BUDGET: 14_000,
}));
vi.mock('@/lib/ai/agent-data-lifecycle', () => ({ persistGroundedMemories: async () => undefined }));
vi.mock('@/lib/ai/pulse-provider', () => ({ generatePulseAnswer: async (system: string, user: string) => {
  h.requests.push({ system, user }); return { text: 'Supported answer.', model: 'test', tokensUsed: 1 };
} }));
vi.mock('@/lib/entities/runtime', async original => ({ ...await original<typeof import('@/lib/entities/runtime')>(),
  startQueryEntityEvidence: () => ({ cancel: () => {}, collectForConsumer: async () => h.entity,
    collectResult: async () => { throw new Error('UNUSED'); }, collect: async () => { throw new Error('UNUSED'); } }) }));

import { POST } from '@/app/api/agent/chat/route';
import { appendEntityEvidenceWithPersonStatus, PERSON_EVIDENCE_UNAVAILABLE_NOTICE } from '@/lib/entities/runtime';
import { estimateTokens } from '@/lib/ai/agent-delivery';

function bundle(type: 'organization' | 'person', name: string): EntityEvidenceBundle {
  return { passages: [], profile: { identityKey: (type === 'person' ? 'b' : 'a').repeat(64), name, type, existingEntityId: null,
    expiresAt: '2030-01-01T00:00:00Z', role: null, evidence: { sourceUrl: 'https://register.test/r', sourceSha256: 'c'.repeat(64),
      snapshotSha256: 'c'.repeat(64), recordId: 'r', asOf: '2026-11-01T00:00:00Z', recordText: `${name} register record` } },
  } as unknown as EntityEvidenceBundle;
}
const unavailable = (bundles: EntityEvidenceBundle[]): QueryEntityEvidenceForConsumer => ({ bundles, status: 'person_evidence_unavailable',
  personDiagnostic: { sqlstate: '42501', message: 'PERSON_READ_FAILED', reader: 'lookup_person_entity_evidence_result' } });
const chat = async () => {
  const response = await POST(new NextRequest('https://app.test/api/agent/chat', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'What is the Western Cape Water Board doing?' }) }));
  await response.text();
  return response;
};

beforeEach(() => {
  h.requests = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

describe('person-unavailable restriction under a full input budget', () => {
  it('reserves the restriction before optional evidence so the final provider request contains it', async () => {
    h.entity = unavailable([bundle('organization', 'Western Cape Water Board'), bundle('person', 'Jane Example')]);
    const response = await chat();
    expect(response.status).toBe(200);
    expect(h.requests).toHaveLength(1);
    const { system, user } = h.requests[0];
    expect(system).toContain(PERSON_EVIDENCE_UNAVAILABLE_NOTICE);
    expect(estimateTokens(system) + estimateTokens(user)).toBeLessThanOrEqual(BUDGET);
    // The base filled the budget, so no optional evidence fitted after the reserved restriction.
    expect(system).not.toContain('Jane Example register record');
  });

  it('reserves nothing when person evidence was read', async () => {
    h.entity = { bundles: [], status: 'complete', personDiagnostic: null };
    await chat();
    expect(h.requests[0].system).not.toContain('PERSON EVIDENCE STATUS');
  });
});

describe('restriction precedence without a reservation', () => {
  const user = 'question';
  it('keeps the restriction and withholds every person record when the restriction does not fit', () => {
    const system = 'S'.repeat(BUDGET * 4 - 40);
    const result = appendEntityEvidenceWithPersonStatus(system, user, [bundle('person', 'Jane Example')], BUDGET, false, true);
    expect(result).toBe(system + PERSON_EVIDENCE_UNAVAILABLE_NOTICE);
    expect(result).not.toContain('Jane Example');
  });
  it('places the restriction before optional evidence and keeps other usable records when it fits', () => {
    const result = appendEntityEvidenceWithPersonStatus('base', user,
      [bundle('organization', 'Western Cape Water Board'), bundle('person', 'Other Person')], BUDGET, false, true);
    expect(result.indexOf(PERSON_EVIDENCE_UNAVAILABLE_NOTICE)).toBe(4);
    expect(result).toContain('Western Cape Water Board register record');
    expect(result).toContain('Other Person register record');
  });
  it('does not add the restriction twice when the caller reserved it', () => {
    const reserved = 'base' + PERSON_EVIDENCE_UNAVAILABLE_NOTICE;
    const result = appendEntityEvidenceWithPersonStatus(reserved, user, [], BUDGET, false, true);
    expect(result).toBe(reserved);
  });
});
