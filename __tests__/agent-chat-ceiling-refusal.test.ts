import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// ---------------------------------------------------------------------------
// The final-ceiling BACKSTOP at the route boundary.
//
// Ordinary corpora can no longer breach the ceiling: chunk bodies, chunk
// counts, PMG records, client memory, the profile block and document titles are
// all bounded, and history is shed with the context rebuilt each time. That is
// the point — but it also means the refusal branch cannot be reached by feeding
// the route more articles. It is a backstop against context this code does not
// yet bound, so it is driven here by an oversized system context directly.
//
// The successful-trimming path is a SEPARATE test in
// agent-chat-route-request.test.ts and is deliberately not an alternative
// outcome here: this test must see 413 or fail.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({
  providerCalls: [] as string[],
  acquired: [] as string[],
  released: [] as string[],
  systemPromptChars: 0,
}));

vi.mock('@/lib/auth/get-client', () => ({
  getCurrentClientOrThrow: async () => ({
    id: 'client-A', userId: 'user-A', name: 'Alpha', email: 'a@example.test',
    plan: 'tier2', entity_limit: 20, is_active: true, status: 'approved',
  }),
  handleAuthError: () => new Response('unauthorized', { status: 401 }),
}));
vi.mock('@/lib/redis/paid-usage-guard', () => ({
  acquirePaidUsage: async () => { h.acquired.push('lease-1'); return { ok: true, token: 'lease-1' }; },
  releasePaidUsage: async (p: { token: string }) => { h.released.push(p.token); },
}));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => null }));
vi.mock('@/lib/ai/agent-context', () => ({
  buildAgentContext: async () => ({
    is_document_grounded_query: false, has_knowledge_base_evidence: false, knowledge_chunks: [],
  }),
  loadClientMemory: async () => '',
  loadAgentSession: async () => ({ messages: [], unavailable: false }),
  appendAgentSession: async () => ({ ok: true, stored: 2, created: true, duplicate: false }),
  updateClientPreferences: async () => undefined,
  // No message in this file asks for one position of an earlier list, so the
  // route's pre-lease positional read never runs here.
  asksForOnePosition: () => false,
}));
vi.mock('@/lib/ai/agent-prompt', () => ({
  // Oversized by construction: stands in for context this code does not bound.
  buildSystemPrompt: () => 'S'.repeat(h.systemPromptChars),
  wrapUntrustedContext: (label: string, body: string) => `\n[${label}]\n${body}`,
  FINAL_INPUT_TOKEN_BUDGET: 14_000,
}));
vi.mock('@/lib/ai/agent-data-lifecycle', () => ({ persistGroundedMemories: async () => undefined }));
vi.mock('@/lib/ai/deepseek', async (original) => ({
  ...await original<typeof import('@/lib/ai/deepseek')>(),
  callDeepSeek: async () => { h.providerCalls.push('deepseek'); return { text: 'x', model: 'q', tokensUsed: 1 }; },
}));
vi.mock('@/lib/ai/gemini', () => ({
  GEMINI_MODEL: 'gemini-test',
  isRetryableGeminiError: () => true,
  callGemini: async () => { h.providerCalls.push('gemini'); return 'x'; },
}));

import { POST } from '@/app/api/agent/chat/route';

const post = (body: Record<string, unknown>) =>
  new NextRequest('https://app.test/api/agent/chat', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

async function drain(res: Response): Promise<string> {
  if (!res.body) return '';
  return await new Response(res.body).text();
}

const QUESTION = 'What is the ANC saying about the water budget?';

beforeEach(() => {
  h.providerCalls = [];
  h.acquired = [];
  h.released = [];
  h.systemPromptChars = 0;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('final-ceiling refusal', () => {
  it('returns exactly 413 REQUEST_CONTEXT_TOO_LARGE and calls no answer provider', async () => {
    // ~20,000 estimated tokens of system context, untrimmable from the route.
    h.systemPromptChars = 80_000;

    const res = await POST(post({ message: QUESTION }));
    const body = await drain(res);

    expect(res.status).toBe(413);
    expect(res.headers.get('Content-Type')).toContain('application/json');

    const parsed = JSON.parse(body) as Record<string, unknown>;
    expect(parsed.error).toBe('REQUEST_CONTEXT_TOO_LARGE');
    expect(typeof parsed.final_estimated_tokens).toBe('number');
    expect(parsed.final_estimated_tokens as number).toBeGreaterThan(14_000);
    expect(parsed.final_input_token_budget).toBe(14_000);
    // The refusal states its basis rather than implying a tokenizer count.
    expect(parsed.estimate_basis).toBe('characters/4, not a tokenizer count');

    // Decisive: neither answer provider was reached.
    expect(h.providerCalls).toEqual([]);
    // And the usage lease acquired for this request was released.
    expect(h.acquired).toEqual(['lease-1']);
    expect(h.released).toEqual(['lease-1']);
  });

  it('shedding history is preferred to refusing, when shedding is enough', async () => {
    // Base context alone fits; only the conversation pushes it over. The route
    // must trim rather than refuse, and must still answer.
    h.systemPromptChars = 40_000;

    const res = await POST(post({
      message: QUESTION,
      conversation_history: Array.from({ length: 20 }, () => ({
        role: 'user', content: 'earlier turn '.repeat(90),
      })),
    }));
    await drain(res);

    expect(res.status).toBe(200);
    expect(h.providerCalls).toEqual(['deepseek']);
    expect(h.released).toEqual(['lease-1']);
  });

  it('refuses when even a bare question cannot fit', async () => {
    // No history at all: nothing is droppable, so the backstop is the only
    // correct outcome.
    h.systemPromptChars = 200_000;
    const res = await POST(post({ message: QUESTION }));
    await drain(res);
    expect(res.status).toBe(413);
    expect(h.providerCalls).toEqual([]);
  });
});
