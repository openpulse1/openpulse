import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Every external dependency is mocked at the module boundary: Clerk, Supabase,
// the usage guard, and all three model providers. Nothing in this file opens a
// socket — a fetch spy at the end asserts that explicitly.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => {
  const state = {
    userId: 'user_abc' as string | null,
    clientRow: {
      id: 'client-1',
      name: 'Test Client',
      email: 't@example.com',
      plan: 'pro',
      entity_limit: 10,
      is_active: true,
      status: 'approved',
    } as Record<string, unknown> | null,

    // Ordered log of the security-relevant steps, used to prove ordering.
    events: [] as string[],

    acquireResult: { ok: true, token: 'lease-token-1' } as unknown,
    releaseCalls: [] as Array<{ userId: string; clientId: string; token: string }>,
    acquireCalls: [] as Array<{ userId: string; clientId: string; plan: unknown }>,

    contextThrows: false,
    geminiThrows: null as Error | null,
    groqThrows: null as Error | null,
    openRouterThrows: null as Error | null,
    knowledgeTitlesThrow: false,

    geminiCalls: 0,
    deepseekCalls: 0,
    deepseekThrows: null as Error | null,
    groqCalls: 0,
    openRouterCalls: 0,
    insertedRows: [] as Array<{ table: string; row: unknown }>,
  };

  return { state };
});

vi.mock('@clerk/nextjs/server', () => ({
  auth: async () => ({ userId: h.state.userId }),
}));

vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => ({
    from: (table: string) => {
      const builder: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'order', 'limit', 'neq', 'not', 'gte', 'in', 'or', 'filter']) {
        builder[m] = () => builder;
      }
      builder.maybeSingle = async () => ({ data: table === 'clients' ? h.state.clientRow : null, error: null });
      builder.single = async () => ({ data: null, error: null });
      builder.insert = async (row: unknown) => {
        h.state.insertedRows.push({ table, row });
        return { data: null, error: null };
      };
      builder.upsert = async () => ({ data: null, error: null });
      builder.then = (ok: unknown, err: unknown) =>
        Promise.resolve({ data: [], error: null, count: 0 }).then(ok as never, err as never);
      return builder;
    },
  }),
}));

vi.mock('@/lib/redis/paid-usage-guard', () => ({
  acquirePaidUsage: async (params: { userId: string; clientId: string; plan: unknown }) => {
    h.state.events.push('acquire');
    h.state.acquireCalls.push(params);
    return h.state.acquireResult;
  },
  releasePaidUsage: async (params: { userId: string; clientId: string; token: string }) => {
    h.state.events.push('release');
    h.state.releaseCalls.push(params);
  },
}));

vi.mock('@/lib/ai/agent-context', () => ({
  buildAgentContext: async () => {
    h.state.events.push('context');
    if (h.state.contextThrows) throw new Error('context build failed');
    return { is_document_grounded_query: false, has_knowledge_base_evidence: false, knowledge_chunks: [] };
  },
  loadClientMemory: async () => '',
  loadAgentSession: async () => ({ messages: [], unavailable: false }),
  appendAgentSession: async () => ({ ok: true, stored: 2, created: true, duplicate: false }),
  updateClientPreferences: async () => undefined,
  // No message in this file asks for one position of an earlier list, so the
  // route's pre-lease positional read never runs here.
  asksForOnePosition: () => false,
}));

vi.mock('@/lib/ai/agent-prompt', () => ({
  buildSystemPrompt: () => 'SYSTEM CONTEXT FIXTURE',
  // Both were missing. wrapUntrustedContext threw inside the route's prompt
  // try/catch, so these tests were silently exercising the FALLBACK prompt
  // rather than the real assembly path; the budget constant then threw outside
  // it. Mocks must export what the module under test imports.
  wrapUntrustedContext: (label: string, body: string) => `\n[${label}]\n${body}`,
  FINAL_INPUT_TOKEN_BUDGET: 14_000,
}));

vi.mock('@/lib/ai/gemini', () => ({
  GEMINI_MODEL: 'gemini-test',
  isRetryableGeminiError: () => true,
  callGemini: async () => {
    h.state.events.push('provider:gemini');
    h.state.geminiCalls += 1;
    if (h.state.geminiThrows) throw h.state.geminiThrows;
    return 'Gemini answer about coalition shifts.';
  },
}));
vi.mock('@/lib/ai/deepseek', async (original) => ({
  ...await original<typeof import('@/lib/ai/deepseek')>(),
  callDeepSeek: async () => {
    h.state.events.push('provider:deepseek');
    h.state.deepseekCalls += 1;
    if (h.state.deepseekThrows) throw h.state.deepseekThrows;
    return { text: 'DeepSeek answer about coalition shifts.', model: 'deepseek-test', tokensUsed: 42 };
  },
}));

vi.mock('@/lib/ai/groq', () => ({
  GROQ_MODEL: 'groq-test',
  isRetryableGroqError: () => true,
  callGroq: async () => {
    h.state.events.push('provider:groq');
    h.state.groqCalls += 1;
    if (h.state.groqThrows) throw h.state.groqThrows;
    return 'Groq answer about coalition shifts.';
  },
}));

vi.mock('@/lib/ai/openrouter', () => ({
  OPENROUTER_MODEL: 'openrouter-test',
  callOpenRouterFallback: async () => {
    h.state.events.push('provider:openrouter');
    h.state.openRouterCalls += 1;
    if (h.state.openRouterThrows) throw h.state.openRouterThrows;
    return 'OpenRouter answer about coalition shifts.';
  },
}));

vi.mock('@/lib/knowledge/search', () => ({
  // Iterated by the route's display formatter, after the provider returns and
  // before the Response is constructed — the natural injection point for a
  // response-construction failure.
  CANONICAL_KNOWLEDGE_SOURCE_TITLES: {
    [Symbol.iterator]() {
      if (h.state.knowledgeTitlesThrow) throw new Error('title normalisation failed');
      return [][Symbol.iterator]();
    },
  },
}));

import type { NextRequest } from 'next/server';
import { POST as chatPost } from '@/app/api/agent/chat/route';
import { POST as morningBriefPost } from '@/app/api/agent/morning-brief/route';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function chatRequest(body: unknown, init: RequestInit = {}): NextRequest {
  return new Request('http://localhost/api/agent/chat', {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...init,
  }) as unknown as NextRequest;
}

async function readBody(res: Response): Promise<string> {
  return await res.text();
}

/** Reassembles the text carried by the SSE `text` events, which both routes
 *  emit in fragments (word groups for chat, single words for morning-brief). */
function sseText(body: string): string {
  return body
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice('data: '.length)) as { type: string; text?: string })
    .filter((event) => event.type === 'text')
    .map((event) => event.text ?? '')
    .join('');
}

function providerCallCount(): number {
  return h.state.deepseekCalls + h.state.geminiCalls + h.state.groqCalls + h.state.openRouterCalls;
}

function contextWasBuilt(): boolean {
  return h.state.events.includes('context');
}

const VALID_QUERY = { message: 'What narrative shifts happened in KwaZulu-Natal this week?' };

beforeEach(() => {
  h.state.userId = 'user_abc';
  h.state.clientRow = {
    id: 'client-1',
    name: 'Test Client',
    email: 't@example.com',
    plan: 'pro',
    entity_limit: 10,
    is_active: true,
    status: 'approved',
  };
  h.state.events = [];
  h.state.acquireResult = { ok: true, token: 'lease-token-1' };
  h.state.acquireCalls = [];
  h.state.releaseCalls = [];
  h.state.contextThrows = false;
  h.state.geminiThrows = null;
  h.state.groqThrows = null;
  h.state.openRouterThrows = null;
  h.state.knowledgeTitlesThrow = false;
  h.state.geminiCalls = 0;
  h.state.deepseekCalls = 0;
  h.state.deepseekThrows = null;
  h.state.groqCalls = 0;
  h.state.openRouterCalls = 0;
  h.state.insertedRows = [];
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Ordering: auth -> validation -> guard
// ---------------------------------------------------------------------------

describe('agent/chat — authentication precedes validation and the usage guard', () => {
  it('returns 401 without a Clerk session and never reaches the guard', async () => {
    h.state.userId = null;

    const res = await chatPost(chatRequest(VALID_QUERY));

    expect(res.status).toBe(401);
    expect(h.state.acquireCalls).toHaveLength(0);
    expect(providerCallCount()).toBe(0);
    expect(contextWasBuilt()).toBe(false);
  });

  it('returns 403 for a pending client and never reaches the guard', async () => {
    h.state.clientRow = { ...(h.state.clientRow as object), status: 'pending' };

    const res = await chatPost(chatRequest(VALID_QUERY));

    expect(res.status).toBe(403);
    expect(h.state.acquireCalls).toHaveLength(0);
    expect(providerCallCount()).toBe(0);
  });

  it('rejects an unauthenticated oversized body on authentication, before size checks', async () => {
    h.state.userId = null;

    const res = await chatPost(chatRequest({ message: 'x'.repeat(64 * 1024) }));

    expect(res.status).toBe(401);
    expect(h.state.acquireCalls).toHaveLength(0);
  });
});

describe('agent/chat — validation precedes the usage guard', () => {
  it('returns 413 for an oversized body without consuming allowance', async () => {
    const res = await chatPost(chatRequest({ message: 'x'.repeat(64 * 1024) }));

    expect(res.status).toBe(413);
    await expect(res.json()).resolves.toEqual({ error: 'REQUEST_TOO_LARGE' });
    expect(h.state.acquireCalls).toHaveLength(0);
    expect(providerCallCount()).toBe(0);
    expect(contextWasBuilt()).toBe(false);
  });

  it('returns 413 for a fragmented oversized body without consuming allowance', async () => {
    const payload = new TextEncoder().encode(JSON.stringify({ message: 'x'.repeat(64 * 1024) }));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < payload.byteLength; i += 256) {
          controller.enqueue(payload.subarray(i, Math.min(i + 256, payload.byteLength)));
        }
        controller.close();
      },
    });

    const res = await chatPost(
      new Request('http://localhost/api/agent/chat', {
        method: 'POST',
        body: stream,
        // @ts-expect-error duplex is required by undici for a streaming body
        duplex: 'half',
      }) as unknown as NextRequest
    );

    expect(res.status).toBe(413);
    expect(h.state.acquireCalls).toHaveLength(0);
  });

  it('returns 400 INVALID_JSON for malformed JSON without consuming allowance', async () => {
    const res = await chatPost(chatRequest('{ not json'));

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: 'INVALID_JSON' });
    expect(h.state.acquireCalls).toHaveLength(0);
    expect(providerCallCount()).toBe(0);
  });

  it('returns 400 INVALID_REQUEST for schema violations without consuming allowance', async () => {
    const res = await chatPost(chatRequest({ message: '', request_type: 'admin' }));

    expect(res.status).toBe(400);
    const payload = await res.json();
    expect(payload.error).toBe('INVALID_REQUEST');
    expect(payload.details).toEqual(['message', 'request_type']);
    expect(h.state.acquireCalls).toHaveLength(0);
    expect(providerCallCount()).toBe(0);
  });

  it('rejects an over-long conversation_history without consuming allowance', async () => {
    const res = await chatPost(
      chatRequest({
        ...VALID_QUERY,
        conversation_history: Array.from({ length: 21 }, () => ({ role: 'user', content: 'x' })),
      })
    );

    expect(res.status).toBe(400);
    expect(h.state.acquireCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Deterministic responses bypass paid allowance
// ---------------------------------------------------------------------------

describe('agent/chat — deterministic responses bypass the paid guard', () => {
  it.each([
    ['hi', 'greeting'],
    ['hello', 'greeting'],
    ['help', 'help_request'],
    ['what can you do', 'help_request'],
    ['ok', 'vague_or_empty'],
    ['   ', 'vague_or_empty (whitespace-only)'],
  ])('%s (%s) never acquires allowance or calls a provider', async (message) => {
    const res = await chatPost(chatRequest({ message }));

    expect(res.status).toBe(200);
    expect(h.state.acquireCalls).toHaveLength(0);
    expect(h.state.releaseCalls).toHaveLength(0);
    expect(providerCallCount()).toBe(0);
    expect(contextWasBuilt()).toBe(false);

    const body = await readBody(res);
    expect(body).toContain('data: {"type":"text"');
    expect(body).toContain('"type":"done"');
  });
});

// ---------------------------------------------------------------------------
// Guard rejections stop all spend
// ---------------------------------------------------------------------------

describe('agent/chat — guard rejections prevent context and provider calls', () => {
  it('returns 429 RATE_LIMITED with an accurate Retry-After', async () => {
    h.state.acquireResult = {
      ok: false,
      status: 429,
      error: 'RATE_LIMITED',
      retryAfterSeconds: 37,
      scope: 'user_minute',
    };

    const res = await chatPost(chatRequest(VALID_QUERY));

    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('37');
    await expect(res.json()).resolves.toEqual({ error: 'RATE_LIMITED' });
    expect(contextWasBuilt()).toBe(false);
    expect(providerCallCount()).toBe(0);
    expect(h.state.releaseCalls).toHaveLength(0);
  });

  it('returns 503 USAGE_GUARD_UNAVAILABLE and never spends', async () => {
    h.state.acquireResult = { ok: false, status: 503, error: 'USAGE_GUARD_UNAVAILABLE' };

    const res = await chatPost(chatRequest(VALID_QUERY));

    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({ error: 'USAGE_GUARD_UNAVAILABLE' });
    expect(res.headers.get('Retry-After')).toBeNull();
    expect(contextWasBuilt()).toBe(false);
    expect(providerCallCount()).toBe(0);
    expect(h.state.releaseCalls).toHaveLength(0);
  });

  it('acquires with the server-derived identity and plan, never request-supplied values', async () => {
    await chatPost(chatRequest({ ...VALID_QUERY, session_id: 'attacker', client_id: 'other-client' }));

    expect(h.state.acquireCalls).toEqual([
      { userId: 'user_abc', clientId: 'client-1', plan: 'pro' },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Lease release on every path
// ---------------------------------------------------------------------------

describe('agent/chat — lease release', () => {
  it('releases the caller token on success', async () => {
    const res = await chatPost(chatRequest(VALID_QUERY));

    expect(res.status).toBe(200);
    expect(h.state.releaseCalls).toEqual([
      { userId: 'user_abc', clientId: 'client-1', token: 'lease-token-1' },
    ]);
  });

  it('releases on context failure', async () => {
    h.state.contextThrows = true;

    const res = await chatPost(chatRequest(VALID_QUERY));

    expect(res.status).toBe(200); // existing fallback SSE behaviour, unchanged
    expect(h.state.releaseCalls).toHaveLength(1);
    expect(h.state.releaseCalls[0].token).toBe('lease-token-1');
  });

  it('releases on total provider failure', async () => {
    h.state.deepseekThrows = new Error('deepseek down');
    h.state.geminiThrows = new Error('gemini down');
    h.state.groqThrows = new Error('groq down');

    const res = await chatPost(chatRequest(VALID_QUERY));

    expect(res.status).toBe(200);
    expect(h.state.releaseCalls).toHaveLength(1);
  });

  it('releases on response-construction failure after the provider returned', async () => {
    h.state.knowledgeTitlesThrow = true;

    const res = await chatPost(chatRequest(VALID_QUERY));

    expect(res.status).toBe(200);
    expect(h.state.deepseekCalls).toBe(1);
    expect(h.state.releaseCalls).toHaveLength(1);
    expect(h.state.releaseCalls[0].token).toBe('lease-token-1');
  });

  it('releases exactly once, after the provider call', async () => {
    await chatPost(chatRequest(VALID_QUERY));

    expect(h.state.releaseCalls).toHaveLength(1);
    expect(h.state.events.indexOf('release')).toBeGreaterThan(h.state.events.indexOf('provider:deepseek'));
  });

  it('acquires before context construction and any provider call', async () => {
    await chatPost(chatRequest(VALID_QUERY));

    const acquire = h.state.events.indexOf('acquire');
    expect(acquire).toBeGreaterThan(-1);
    expect(acquire).toBeLessThan(h.state.events.indexOf('context'));
    expect(acquire).toBeLessThan(h.state.events.indexOf('provider:deepseek'));
  });

  it('releases the token it acquired, not a request-supplied one', async () => {
    h.state.acquireResult = { ok: true, token: 'server-issued-token' };

    await chatPost(chatRequest({ ...VALID_QUERY, token: 'attacker-token' }));

    expect(h.state.releaseCalls[0].token).toBe('server-issued-token');
  });
});

// ---------------------------------------------------------------------------
// Successful behaviour is unchanged
// ---------------------------------------------------------------------------

describe('agent/chat — successful behaviour preserved', () => {
  it('streams the SSE event format unchanged', async () => {
    const res = await chatPost(chatRequest(VALID_QUERY));

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/event-stream');
    expect(res.headers.get('Cache-Control')).toBe('no-cache');
    expect(res.headers.get('X-Accel-Buffering')).toBe('no');

    const body = await readBody(res);
    expect(body).toContain('data: {"type":"text"');
    expect(body.trimEnd().endsWith('data: {"type":"done","tokens_used":42}')).toBe(true);
    expect(sseText(body)).toBe('DeepSeek answer about coalition shifts.');
  });

  it('uses DeepSeek then Gemini without reaching Groq', async () => {
    h.state.deepseekThrows = new Error('deepseek down');

    const res = await chatPost(chatRequest(VALID_QUERY));
    const body = await readBody(res);

    expect(h.state.events.filter((e) => e.startsWith('provider:'))).toEqual([
      'provider:deepseek',
      'provider:gemini',
    ]);
    expect(sseText(body)).toBe('Gemini answer about coalition shifts.');
  });

  it('still logs the query after a successful response', async () => {
    const res = await chatPost(chatRequest(VALID_QUERY));
    await readBody(res);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(h.state.insertedRows.map((r) => r.table)).toContain('agent_queries');
  });

  it('accepts a maximal legal request', async () => {
    const res = await chatPost(
      chatRequest({
        message: 'a'.repeat(4000),
        session_id: 'a'.repeat(128),
        request_type: 'weekly_summary',
        conversation_history: Array.from({ length: 6 }, () => ({ role: 'user', content: 'a'.repeat(4000) })),
        articleId: 'abcd1234',
      })
    );

    expect(res.status).toBe(200);
    expect(h.state.acquireCalls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Morning brief
// ---------------------------------------------------------------------------

describe('agent/morning-brief', () => {
  it('returns 401 without a session and never reaches the guard', async () => {
    h.state.userId = null;

    const res = await morningBriefPost();

    expect(res.status).toBe(401);
    expect(h.state.acquireCalls).toHaveLength(0);
    expect(providerCallCount()).toBe(0);
  });

  it('acquires the guard before building context', async () => {
    await morningBriefPost();

    const acquire = h.state.events.indexOf('acquire');
    expect(acquire).toBeGreaterThan(-1);
    expect(acquire).toBeLessThan(h.state.events.indexOf('context'));
  });

  it('returns 429 with Retry-After and never spends', async () => {
    h.state.acquireResult = {
      ok: false,
      status: 429,
      error: 'RATE_LIMITED',
      retryAfterSeconds: 12,
      scope: 'client_day',
    };

    const res = await morningBriefPost();

    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('12');
    await expect(res.json()).resolves.toEqual({ error: 'RATE_LIMITED' });
    expect(contextWasBuilt()).toBe(false);
    expect(providerCallCount()).toBe(0);
  });

  it('returns 503 and never spends when the guard is unavailable', async () => {
    h.state.acquireResult = { ok: false, status: 503, error: 'USAGE_GUARD_UNAVAILABLE' };

    const res = await morningBriefPost();

    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({ error: 'USAGE_GUARD_UNAVAILABLE' });
    expect(contextWasBuilt()).toBe(false);
    expect(providerCallCount()).toBe(0);
  });

  it('releases the lease on success', async () => {
    const res = await morningBriefPost();

    expect(res.status).toBe(200);
    expect(h.state.releaseCalls).toEqual([
      { userId: 'user_abc', clientId: 'client-1', token: 'lease-token-1' },
    ]);
  });

  it('releases the lease when context building fails, preserving the 404', async () => {
    h.state.contextThrows = true;

    const res = await morningBriefPost();

    expect(res.status).toBe(404);
    expect(h.state.releaseCalls).toHaveLength(1);
    expect(providerCallCount()).toBe(0);
  });

  it('releases the lease when every provider fails', async () => {
    h.state.deepseekThrows = new Error('deepseek down');
    h.state.geminiThrows = new Error('gemini down');
    h.state.groqThrows = new Error('groq down');
    h.state.openRouterThrows = new Error('openrouter down');

    const res = await morningBriefPost();

    expect(res.status).toBe(200);
    expect(h.state.releaseCalls).toHaveLength(1);
  });

  it('uses DeepSeek then Gemini and preserves SSE format', async () => {
    h.state.deepseekThrows = new Error('deepseek down');

    const res = await morningBriefPost();
    const body = await readBody(res);

    expect(h.state.events.filter((e) => e.startsWith('provider:'))).toEqual([
      'provider:deepseek',
      'provider:gemini',
    ]);
    expect(res.headers.get('Content-Type')).toBe('text/event-stream');
    expect(body).toContain('data: {"type":"text"');
    expect(body).toContain('"type":"done"');
    expect(sseText(body)).toBe('Gemini answer about coalition shifts.');
  });
});

// ---------------------------------------------------------------------------
// No real I/O
// ---------------------------------------------------------------------------

describe('no external I/O occurs', () => {
  it('never calls global fetch across a full chat and morning-brief round trip', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await readBody(await chatPost(chatRequest(VALID_QUERY)));
    await readBody(await morningBriefPost());

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
