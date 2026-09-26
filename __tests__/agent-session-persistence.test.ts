import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// ---------------------------------------------------------------------------
// Conversation persistence through the REAL chat route.
//
// Production evidence, 2026-09-08 01:48 UTC: the answer was delivered and the
// agent_queries row landed, but the agent_sessions row for the fresh session
// was never written, and client_preferences was not updated either. Only the
// FIRST await inside the post-response task completed.
//
// Two causes are separable, and this file keeps them separate:
//   DEMONSTRATED — the write is not awaited before the response resolves, and
//     the stored history is REPLACED by the newest pair instead of appended.
//     Both are reproducible here, deterministically.
//   HYPOTHESIS — that the specific production miss was the serverless
//     invocation ending before the floating task ran. Consistent with the
//     evidence, but not reproducible offline and not asserted as fact.
// ---------------------------------------------------------------------------

type Msg = { role: string; content: string };
type Row = { client_id: string; session_id: string; messages: Msg[]; updated_at: string };

const h = vi.hoisted(() => ({
  rows: [] as Row[],
  queries: [] as unknown[],
  providerCalls: [] as string[],
  readError: false,
  writeError: false,
  /** Fires once, between a read and its write, to simulate a concurrent request. */
  interleave: null as null | (() => void),
  writes: 0,
  /** When set, the session write blocks until released. */
  writeGate: null as null | Promise<void>,
  clientId: 'client-A' as string,
  providerInputs: [] as string[],
  released: [] as string[],
  /** When set, the session READ blocks until released. */
  readGate: null as null | Promise<void>,
  /** How the fake client answers our abort. */
  writeMode: 'ok' as 'ok' | 'reject-on-abort' | 'error-on-abort' | 'ignore-abort',
  clientMode: 'ok' as 'ok' | 'null' | 'throws',
}));

/** Resolves/rejects only once our deadline aborts — the three ways a real
 *  client can respond to cancellation. */
function respondToAbort(signal: AbortSignal | undefined, mode: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const act = () => {
      if (mode === 'reject-on-abort') reject(new Error('AbortError'));
      else if (mode === 'error-on-abort') resolve({ data: null, error: { code: '57014' } });
      // 'ignore-abort': never settles.
    };
    if (!signal) return;
    if (signal.aborted) { act(); return; }
    signal.addEventListener('abort', act, { once: true });
  });
}

function sessionTable() {
  const find = (c: string, s: string) => h.rows.find((r) => r.client_id === c && r.session_id === s);
  return {
    select() {
      const filters: Record<string, string> = {};
      const api: Record<string, unknown> = {
        eq(col: string, val: string) { filters[col] = val; return api; },
        async maybeSingle() {
          if (h.readGate) await h.readGate;
          if (h.readError) return { data: null, error: { code: 'PGRST500' } };
          const row = find(filters.client_id!, filters.session_id!);
          return { data: row ? { messages: row.messages, updated_at: row.updated_at } : null, error: null };
        },
        async single() { return api.maybeSingle as never; },
      };
      return api;
    },
    insert(payload: Row) {
      let signal: AbortSignal | undefined;
      const api: Record<string, unknown> = {
        abortSignal(sig: AbortSignal) { signal = sig; return api; },
        async select() {
          if (h.writeMode !== 'ok') return respondToAbort(signal, h.writeMode) as never;
          if (h.writeGate) await h.writeGate;
          if (h.writeError) return { data: null, error: { code: '42501' } };
          if (find(payload.client_id, payload.session_id)) {
            return { data: null, error: { code: '23505' } };   // unique violation
          }
          h.rows.push({ ...payload, messages: [...payload.messages] });
          h.writes += 1;
          return { data: [{ id: 'x' }], error: null };
        },
      };
      return api;
    },
    update(payload: { messages: Msg[]; updated_at: string }) {
      const filters: Record<string, string> = {};
      let signal: AbortSignal | undefined;
      const api: Record<string, unknown> = {
        eq(col: string, val: string) { filters[col] = val; return api; },
        abortSignal(sig: AbortSignal) { signal = sig; return api; },
        async select() {
          if (h.writeMode !== 'ok') return respondToAbort(signal, h.writeMode) as never;
          if (h.writeGate) await h.writeGate;
          if (h.writeError) return { data: null, error: { code: '42501' } };
          if (h.interleave) { const fn = h.interleave; h.interleave = null; fn(); }
          const row = find(filters.client_id!, filters.session_id!);
          // Optimistic concurrency: the compare-and-set token must still match.
          if (!row || (filters.updated_at && row.updated_at !== filters.updated_at)) {
            return { data: [], error: null };
          }
          row.messages = [...payload.messages];
          row.updated_at = payload.updated_at;
          h.writes += 1;
          return { data: [{ id: 'x' }], error: null };
        },
      };
      return api;
    },
    upsert(payload: Row) {
      const row = find(payload.client_id, payload.session_id);
      if (row) { row.messages = [...payload.messages]; row.updated_at = payload.updated_at; }
      else h.rows.push({ ...payload, messages: [...payload.messages] });
      h.writes += 1;
      return Promise.resolve({ data: null, error: null });
    },
  };
}

vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => {
    if (h.clientMode === 'throws') throw new Error('supabaseUrl is required.');
    if (h.clientMode === 'null') return null;
    return {
    from(table: string) {
      if (table === 'agent_sessions') return sessionTable();
      if (table === 'agent_queries') {
        return { insert: async (r: unknown) => { h.queries.push(r); return { error: null }; } };
      }
      // client_preferences and anything else: inert but chainable.
      const inert: Record<string, unknown> = {
        select: () => inert, eq: () => inert, order: () => inert, limit: () => inert,
        single: async () => ({ data: null, error: null }),
        maybeSingle: async () => ({ data: null, error: null }),
        upsert: async () => ({ data: null, error: null }),
        insert: async () => ({ data: null, error: null }),
        then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(ok),
      };
      return inert;
    },
      rpc: async () => ({ data: null, error: null }),
    };
  },
}));

vi.mock('@/lib/auth/get-client', () => ({
  getCurrentClientOrThrow: async () => ({
    id: h.clientId ?? 'client-A', userId: 'user-A', name: 'Alpha', email: 'a@example.test',
    plan: 'tier2', entity_limit: 20, is_active: true, status: 'approved',
  }),
  handleAuthError: () => new Response('unauthorized', { status: 401 }),
}));
vi.mock('@/lib/redis/paid-usage-guard', () => ({
  acquirePaidUsage: async () => ({ ok: true, token: 'lease-1' }),
  releasePaidUsage: async (p: { token: string }) => { h.released.push(p.token); },
}));
vi.mock('@/lib/ai/agent-context', async (io) => {
  const actual = await io<typeof import('@/lib/ai/agent-context')>();
  return {
    ...actual,                       // real session read/write — the code under test
    buildAgentContext: async () => ({
      is_document_grounded_query: false, has_knowledge_base_evidence: false, knowledge_chunks: [],
    }),
    loadClientMemory: async () => '',
    updateClientPreferences: async () => undefined,
  };
});
vi.mock('@/lib/ai/agent-prompt', async (io) => {
  const actual = await io<typeof import('@/lib/ai/agent-prompt')>();
  return { ...actual, buildSystemPrompt: () => 'SYSTEM FIXTURE' };
});
vi.mock('@/lib/ai/agent-data-lifecycle', () => ({ persistGroundedMemories: async () => undefined }));
vi.mock('@/lib/ai/deepseek', async (io) => ({
  ...await io<typeof import('@/lib/ai/deepseek')>(),
  callDeepSeek: async (_s: string, user: string) => {
    h.providerCalls.push('deepseek');
    h.providerInputs.push(user);
    return { text: `answered:${user.slice(-24)}`, model: 'deepseek-test', tokensUsed: 5 };
  },
}));
vi.mock('@/lib/ai/gemini', () => ({
  GEMINI_MODEL: 'gemini-test', isRetryableGeminiError: () => true,
  callGemini: async () => { h.providerCalls.push('gemini'); return 'g'; },
}));

import { POST } from '@/app/api/agent/chat/route';

const SESSION = 'sess-1';
const post = (body: Record<string, unknown>) =>
  new NextRequest('https://app.test/api/agent/chat', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
let lastBody = '';
async function ask(message: string, session = SESSION) {
  const res = await POST(post({ message, session_id: session, request_type: 'query' }));
  lastBody = res.body ? await new Response(res.body).text() : '';
  return res;
}
/** The visible text the caller received, reassembled from the SSE events. */
function deliveredText(): string {
  return lastBody.split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => { try { return JSON.parse(l.slice(6)) as { type?: string; text?: string }; } catch { return {}; } })
    .filter((e) => e.type === 'text')
    .map((e) => e.text ?? '')
    .join('');
}
const stored = (session = SESSION, client = 'client-A') =>
  h.rows.find((r) => r.client_id === client && r.session_id === session)?.messages ?? [];

beforeEach(() => {
  h.rows = []; h.queries = []; h.providerCalls = [];
  h.readError = false; h.writeError = false; h.interleave = null; h.writes = 0;
  h.writeGate = null; h.clientId = 'client-A';
  h.providerInputs = []; h.released = []; h.readGate = null;
  h.writeMode = 'ok'; h.clientMode = 'ok';
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('a completed exchange is persisted before the response resolves', () => {
  it('stores the exchange by the time the caller has the answer', async () => {
    const res = await ask('What is the water budget position?');
    expect(res.status).toBe(200);
    // No waiting, no polling: an immediate follow-up must be able to read this.
    expect(stored()).toHaveLength(2);
    expect(stored()[0]!.role).toBe('user');
    expect(stored()[1]!.role).toBe('assistant');
  });

  it('APPENDS across exchanges instead of replacing the history', async () => {
    await ask('First question');
    await ask('Second question');
    await ask('Third question');
    const msgs = stored();
    expect(msgs).toHaveLength(6);
    expect(msgs.filter((m) => m.role === 'user').map((m) => m.content))
      .toEqual(['First question', 'Second question', 'Third question']);
  });

  it('an immediate follow-up sees the previous exchange in its own request', async () => {
    await ask('Original question about admissions');
    await ask('Which publication reported that?');
    // The second call assembles history from storage; the provider must have
    // received the earlier exchange, not just the follow-up.
    expect(h.providerCalls).toHaveLength(2);
    // The decisive assertion: the earlier exchange is in the SECOND provider
    // request, not merely sitting in storage.
    expect(h.providerInputs[1]).toContain('Original question about admissions');
    expect(stored().map((m) => m.content)).toContain('Original question about admissions');
  });
});

describe('the write is awaited, not merely started', () => {
  it('does not resolve the response while the session write is still pending', async () => {
    // DEMONSTRATED CAUSE: with a floating task the response resolves first and
    // the row may never be written. Gating the write makes that visible without
    // depending on any serverless behaviour.
    let release!: () => void;
    h.writeGate = new Promise<void>((r) => { release = r; });

    let resolved = false;
    const pending = ask('Gated question').then((res) => { resolved = true; return res; });

    await new Promise((r) => setTimeout(r, 30));
    expect(resolved, 'the response must not be delivered before the exchange is stored').toBe(false);

    release();
    const res = await pending;
    expect(res.status).toBe(200);
    expect(stored()).toHaveLength(2);
  });
});

describe('retention, failure and isolation', () => {
  it('retains the newest twenty messages and drops the oldest', async () => {
    for (let i = 1; i <= 12; i += 1) await ask(`Question ${i}`);
    const msgs = stored();
    expect(msgs).toHaveLength(20);                       // 10 exchanges
    const users = msgs.filter((m) => m.role === 'user').map((m) => m.content);
    expect(users).toHaveLength(10);
    expect(users[0]).toBe('Question 3');                 // 1 and 2 aged out
    expect(users[9]).toBe('Question 12');
  });

  it('still delivers the answer when the session write fails, and does not claim it saved', async () => {
    h.writeError = true;
    const res = await ask('Write will fail');
    expect(res.status).toBe(200);                        // answer preserved
    expect(stored()).toHaveLength(0);
    const saveLogs = vi.mocked(console.log).mock.calls
      .filter((c) => String(c[0]).includes('session persistence'));
    expect(saveLogs.length).toBeGreaterThan(0);
    const last = saveLogs[saveLogs.length - 1]![1] as { saved: boolean; failure_code: string };
    expect(last.saved).toBe(false);
    expect(last.failure_code).toBe('write_error');
  });

  it('still answers when the history read fails, and records it as unavailable', async () => {
    h.readError = true;
    const res = await ask('Read will fail');
    expect(res.status).toBe(200);
    const saveLogs = vi.mocked(console.log).mock.calls
      .filter((c) => String(c[0]).includes('session persistence'));
    const last = saveLogs[saveLogs.length - 1]![1] as { history_unavailable: boolean; saved: boolean };
    expect(last.history_unavailable).toBe(true);
    // A failed read must not be reported as a saved conversation either.
    expect(last.saved).toBe(false);
  });

  it('never leaks a sanitized failure code into message content', async () => {
    h.writeError = true;
    await ask('Sanitisation check');
    for (const call of vi.mocked(console.error).mock.calls) {
      const payload = JSON.stringify(call[1] ?? '');
      expect(payload).not.toContain('Sanitisation check');
    }
  });

  it('does not lose an exchange when a concurrent request writes between read and write', async () => {
    await ask('First exchange');
    // A competing request lands its own exchange after our read, before our
    // compare-and-set. The CAS must fail, and the retry must preserve both.
    h.interleave = () => {
      const row = h.rows[0]!;
      row.messages = [...row.messages,
        { role: 'user', content: 'Competing exchange' },
        { role: 'assistant', content: 'Competing answer' }];
      row.updated_at = new Date(Date.parse(row.updated_at) + 1000).toISOString();
    };
    await ask('Second exchange');

    const contents = stored().map((m) => m.content);
    expect(contents).toContain('First exchange');
    expect(contents).toContain('Competing exchange');
    expect(contents).toContain('Second exchange');
  });

  it('does not append the same exchange twice', async () => {
    const { appendAgentSession } = await import('@/lib/ai/agent-context');
    const { createServiceClient } = await import('@/lib/supabase/server');
    const db = createServiceClient() as never;
    const exchange = [
      { role: 'user', content: 'Repeated question' },
      { role: 'assistant', content: 'Repeated answer' },
    ];
    const first = await appendAgentSession('client-A', SESSION, exchange, db);
    const second = await appendAgentSession('client-A', SESSION, exchange, db);
    expect(first.ok && !first.duplicate).toBe(true);
    expect(second.ok && second.duplicate).toBe(true);
    expect(stored()).toHaveLength(2);
  });

  it('keeps two clients on the same session id completely separate', async () => {
    h.clientId = 'client-A';
    await ask('Alpha question', 'shared-session');
    h.clientId = 'client-B';
    await ask('Beta question', 'shared-session');

    const alpha = stored('shared-session', 'client-A').map((m) => m.content);
    const beta = stored('shared-session', 'client-B').map((m) => m.content);
    expect(alpha).toContain('Alpha question');
    expect(alpha).not.toContain('Beta question');
    expect(beta).toContain('Beta question');
    expect(beta).not.toContain('Alpha question');
  });
});

describe('bounded persistence under stalls', () => {
  it('delivers the answer and releases the lease when the write stalls past its deadline', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    h.writeGate = new Promise<void>((r) => { release = r; });

    const pending = ask('Question with a stalled write');
    await vi.advanceTimersByTimeAsync(30_000);
    const res = await pending;

    expect(res.status).toBe(200);
    // A timed-out write is INDETERMINATE, never reported as lost.
    const log = vi.mocked(console.log).mock.calls
      .filter((c) => String(c[0]).includes('session persistence')).pop()![1] as
      { state: string; saved: boolean; failure_code: string };
    expect(log.state).toBe('indeterminate');
    expect(log.saved).toBe(false);
    expect(log.failure_code).toBe('timeout');
    // The paid lease is released even though persistence did not complete.
    expect(h.released).toEqual(['lease-1']);
    release();
    vi.useRealTimers();
  });

  it('delivers the answer when the history READ stalls past its deadline', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    h.readGate = new Promise<void>((r) => { release = r; });

    const pending = ask('Question with a stalled read');
    await vi.advanceTimersByTimeAsync(30_000);
    const res = await pending;

    expect(res.status).toBe(200);
    expect(h.providerCalls).toContain('deepseek');       // the answer was generated
    expect(h.released).toEqual(['lease-1']);
    release();
    vi.useRealTimers();
  });

  it('a late-completing write does not corrupt state or throw', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    h.writeGate = new Promise<void>((r) => { release = r; });

    const pending = ask('Late write');
    await vi.advanceTimersByTimeAsync(30_000);
    await pending;                                   // deadline already passed

    // The abandoned write now finishes. Nothing may throw, and the row it
    // writes is the one it always intended to write.
    release();
    await vi.advanceTimersByTimeAsync(100);
    await Promise.resolve();
    expect(stored().length === 0 || stored().length === 2).toBe(true);
    vi.useRealTimers();
  });
});

describe('exchange identity', () => {
  it('is idempotent for a retried exchange even after another exchange', async () => {
    const { appendAgentSession } = await import('@/lib/ai/agent-context');
    const { createServiceClient } = await import('@/lib/supabase/server');
    const db = createServiceClient() as never;
    const a = [{ role: 'user', content: 'question A' }, { role: 'assistant', content: 'answer A' }];
    const b = [{ role: 'user', content: 'question B' }, { role: 'assistant', content: 'answer B' }];

    await appendAgentSession('client-A', SESSION, a, db);
    await appendAgentSession('client-A', SESSION, b, db);
    const retry = await appendAgentSession('client-A', SESSION, a, db);

    expect(retry.ok && retry.duplicate).toBe(true);
    expect(stored()).toHaveLength(4);               // A and B only
  });

  it('keeps two separate exchanges that happen to be worded identically', async () => {
    const { appendAgentSession } = await import('@/lib/ai/agent-context');
    const { createServiceClient } = await import('@/lib/supabase/server');
    const db = createServiceClient() as never;
    const same = [{ role: 'user', content: 'same words' }, { role: 'assistant', content: 'same answer' }];

    // Distinct requests carry distinct identities, which is what the route does.
    await appendAgentSession('client-A', SESSION, same, db, { exchangeId: 'req-1' });
    await appendAgentSession('client-A', SESSION, same, db, { exchangeId: 'req-2' });
    expect(stored()).toHaveLength(4);

    // …and a retry of req-2 is still idempotent.
    const retry = await appendAgentSession('client-A', SESSION, same, db, { exchangeId: 'req-2' });
    expect(retry.ok && retry.duplicate).toBe(true);
    expect(stored()).toHaveLength(4);
  });

  it('two identical questions through the route are both retained', async () => {
    await ask('Identical question');
    await ask('Identical question');
    const users = stored().filter((m) => m.role === 'user').map((m) => m.content);
    expect(users).toEqual(['Identical question', 'Identical question']);
  });
});

// ---------------------------------------------------------------------------
// Classification must not depend on which promise wins the race. A client can
// answer our abort three ways; all three are the same event — our deadline
// fired — and must be reported identically.
// ---------------------------------------------------------------------------
const lastPersistence = () =>
  vi.mocked(console.log).mock.calls
    .filter((c) => String(c[0]).includes('session persistence')).pop()![1] as
    { state: string; saved: boolean; failure_code: string | null; deterministic?: boolean };

describe('deadline classification is independent of race ordering', () => {
  it.each([
    ['the client rejects on abort', 'reject-on-abort'],
    ['the client returns a PostgREST error on abort', 'error-on-abort'],
    ['the client ignores cancellation entirely', 'ignore-abort'],
  ] as const)('reports indeterminate when %s', async (_label, mode) => {
    vi.useFakeTimers();
    h.writeMode = mode;

    const pending = ask('Question with a cancelled write');
    await vi.advanceTimersByTimeAsync(30_000);
    const res = await pending;

    expect(res.status).toBe(200);                 // answer still delivered
    const log = lastPersistence();
    expect(log.state).toBe('indeterminate');
    expect(log.failure_code).toBe('timeout');
    expect(log.saved).toBe(false);
    expect(h.released).toEqual(['lease-1']);      // lease still released
    vi.useRealTimers();
  });

  it('still classifies an ordinary database error as a write failure', async () => {
    // No deadline fired here, so the normal classification must survive.
    h.writeError = true;
    const res = await ask('Ordinary failure');
    expect(res.status).toBe(200);
    const log = lastPersistence();
    expect(log.state).toBe('not_saved');
    expect(log.failure_code).toBe('write_error');
    expect(h.released).toEqual(['lease-1']);
  });
});

describe('deterministic replies are persisted and reported like any other', () => {
  const GREETING = 'how are you';

  it('retains two exchanges for two separate identical greetings', async () => {
    await ask(GREETING);
    await ask(GREETING);
    const users = stored().filter((m) => m.role === 'user').map((m) => m.content);
    expect(users).toEqual([GREETING, GREETING]);
    expect(h.providerCalls).toHaveLength(0);      // never reached a provider
  });

  it('reports the same persistence state shape as a generated answer', async () => {
    await ask(GREETING);
    const log = lastPersistence();
    expect(log.deterministic).toBe(true);
    expect(log.state).toBe('saved');
    expect(log.saved).toBe(true);
  });

  it('reports an indeterminate timeout on the deterministic path too', async () => {
    vi.useFakeTimers();
    h.writeMode = 'ignore-abort';
    const pending = ask(GREETING);
    await vi.advanceTimersByTimeAsync(30_000);
    const res = await pending;

    expect(res.status).toBe(200);
    const log = lastPersistence();
    expect(log.deterministic).toBe(true);
    expect(log.state).toBe('indeterminate');
    vi.useRealTimers();
  });

  it.each([
    ['the client factory returns null', 'null'],
    ['the client factory THROWS on missing configuration', 'throws'],
  ] as const)('still delivers the reply when %s', async (_label, mode) => {
    h.clientMode = mode;
    const res = await ask(GREETING);

    expect(res.status).toBe(200);
    // The locally generated answer is intact, not a generic failure message.
    expect(deliveredText()).toContain("I'm online.");
    // Nothing was sent to a provider on this path.
    expect(h.providerCalls).toHaveLength(0);
    const log = lastPersistence();
    expect(log.deterministic).toBe(true);
    expect(log.state).toBe('no_client');
    expect(log.saved).toBe(false);
  });

  it('records only a sanitized code when client construction throws', async () => {
    h.clientMode = 'throws';
    await ask(GREETING);
    const calls = vi.mocked(console.error).mock.calls
      .filter((c) => String(c[0]).includes('persistence client unavailable'));
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      // The raw message names configuration; it must never reach the log.
      expect(JSON.stringify(call[1])).not.toContain('supabaseUrl');
    }
  });

  it('creates no persistence client at all when no session id is supplied', async () => {
    h.clientMode = 'throws';   // would throw if a client were created
    const res = await POST(post({ message: GREETING, request_type: 'query' }));
    if (res.body) await new Response(res.body).text();
    expect(res.status).toBe(200);
    expect(lastPersistence().state).toBe('no_session');
  });

  it('is idempotent when the same invocation retries persistence', async () => {
    const { appendAgentSession } = await import('@/lib/ai/agent-context');
    const { createServiceClient } = await import('@/lib/supabase/server');
    const db = createServiceClient() as never;
    const greeting = [
      { role: 'user', content: GREETING },
      { role: 'assistant', content: 'online' },
    ];
    await appendAgentSession('client-A', SESSION, greeting, db, { exchangeId: 'inv-1' });
    const retry = await appendAgentSession('client-A', SESSION, greeting, db, { exchangeId: 'inv-1' });
    expect(retry.ok && retry.duplicate).toBe(true);
    expect(stored()).toHaveLength(2);
  });
});
