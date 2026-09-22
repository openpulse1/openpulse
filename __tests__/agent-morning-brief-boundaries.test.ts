import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installNetworkTrap, makeSupabase, networkAttempts, type SynthArticle, type Ev } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// THE MORNING-BRIEF ROUTE CARRIES THE SAME REQUEST BOUNDARIES AS CHAT.
//
// Both routes assemble the same evidence and send it to the same provider, but
// the brief route grew separately. It appended none of the response rules
// that ban internal notation, it had no final input ceiling — so a request the
// chat route refuses before spending was sent to the provider — and it
// streamed the model's text raw, so a "[REMEMBER: ...]" tag written for the
// memory extractor reached the client and the query log.
//
// These drive the real route. Auth, the usage lease, search, keyword
// extraction, the provider and the query-log write are stubbed at process
// boundaries; evidence assembly and the route's own budgeting are real.
// Delivery — the SSE shape and the connection-issue fallback — is asserted
// unchanged. Nothing here evaluates a generated brief.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({
  client: null as unknown,
  oversizedSystemChars: 0,
  providerText: 'Brief text.',
  providerThrows: false,
  inputs: [] as Array<{ system: string; user: string }>,
  inserted: [] as Array<Record<string, unknown>>,
  released: [] as string[],
}));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.client }));
vi.mock('@/lib/auth/get-client', () => ({
  getCurrentClientOrThrow: async () => ({ id: 'client-1', userId: 'user-1', plan: 'tier2' }),
  handleAuthError: () => new Response('Unauthorized', { status: 401 }),
}));
vi.mock('@/lib/redis/paid-usage-guard', () => ({
  acquirePaidUsage: async () => ({ ok: true, token: 'lease-1' }),
  releasePaidUsage: async (p: { token: string }) => { h.released.push(p.token); },
}));
vi.mock('@/lib/knowledge/search', async (original) => ({
  ...await original<typeof import('@/lib/knowledge/search')>(),
  searchKnowledgeBaseHybrid: async () => ({ results: [], sources: [], vectorAttempted: false, keywordFallbackUsed: false, sourceTitleFallbackUsed: false }),
  searchPmgContent: async () => [],
}));
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async (q: string) => q }));
// The real builder, except when a test asks for a system string too large to
// trim: that is the chat route's own ceiling-refusal fixture, reused so the
// brief route is held to the same boundary.
vi.mock('@/lib/ai/agent-prompt', async (original) => {
  const actual = await original<typeof import('@/lib/ai/agent-prompt')>();
  return {
    ...actual,
    buildSystemPrompt: (...args: Parameters<typeof actual.buildSystemPrompt>) =>
      (h.oversizedSystemChars > 0 ? 'S'.repeat(h.oversizedSystemChars) : actual.buildSystemPrompt(...args)),
  };
});
vi.mock('@/lib/ai/pulse-provider', () => ({
  generatePulseAnswer: async (system: string, user: string) => {
    h.inputs.push({ system, user });
    if (h.providerThrows) throw new Error('provider down');
    return { text: h.providerText, model: 'offline', tokensUsed: 7 };
  },
}));

import { POST } from '@/app/api/agent/morning-brief/route';
import { FINAL_INPUT_TOKEN_BUDGET } from '@/lib/ai/agent-prompt';

const NOW = Date.parse('2026-05-20T05:00:00Z');
const hoursAgo = (n: number) => new Date(NOW - n * 3_600_000).toISOString();
const PASSAGE = 'The Ekurhuleni council approved an emergency water tanker contract for Tembisa on Tuesday. The contract runs for ninety days.';
const article = (o: Partial<SynthArticle> & { id: string; title: string }): SynthArticle => ({
  ev: o.id as Ev, summary: null, content: PASSAGE, source_name: 'Metro Wire', platform: 'rss',
  published_at: hoursAgo(2), created_at: hoursAgo(2), url: `https://wire.example/${o.id}`,
  province_tags: ['gauteng'], issue_categories: [], dominant_themes: [],
  entity_mentions: [{ entity_id: 'ent-anc', entity_name: 'ANC', sentiment_score: -0.3 }],
  ...o,
} as SynthArticle);

function database() {
  const { client } = makeSupabase({
    articles: [article({ id: 'tanker', title: 'Ekurhuleni approves Tembisa water tankers' })],
    entities: [{ id: 'ent-anc', name: 'ANC' }],
    watchlist: [{ entity_id: 'ent-anc', name: 'ANC' }],
  });
  h.client = {
    ...client,
    from(table: string) {
      if (table !== 'agent_queries') return client.from(table);
      return { insert: async (row: Record<string, unknown>) => { h.inserted.push(row); return { error: null }; } };
    },
  };
}

beforeEach(() => {
  installNetworkTrap();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  for (const method of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  h.oversizedSystemChars = 0; h.providerText = 'Brief text.'; h.providerThrows = false;
  h.inputs = []; h.inserted = []; h.released = [];
  database();
});
afterEach(() => {
  expect(networkAttempts()).toEqual([]);
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

/** Reads the stream to its end so the route's post-response work settles. */
async function brief() {
  const res = await POST();
  const body = await res.text();
  await vi.waitFor(() => { if (res.status === 200 && h.inserted.length === 0) throw new Error('query log pending'); });
  return { res, body };
}
const sseEvents = (body: string) => body.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)) as { type: string; text?: string; tokens_used?: number });
const sseText = (body: string) => sseEvents(body).filter((e) => e.type === 'text').map((e) => e.text ?? '').join('');
const estimate = (t: string) => Math.ceil(t.length / 4);

describe('final input ceiling, enforced before the provider is called', () => {
  it('refuses an oversized request with 413 and releases the lease without spending', async () => {
    // 70,000 characters: over the 14,000-token ceiling, under the provider's
    // own 100,000-character guard, so only the route's ceiling can stop it.
    h.oversizedSystemChars = 70_000;
    const res = await POST();
    expect(res.status).toBe(413);
    await expect(res.json()).resolves.toMatchObject({
      error: 'REQUEST_CONTEXT_TOO_LARGE',
      final_input_token_budget: FINAL_INPUT_TOKEN_BUDGET,
      estimate_basis: 'characters/4, not a tokenizer count',
    });
    expect(h.inputs).toHaveLength(0);
    expect(h.released).toEqual(['lease-1']);
    expect(h.inserted).toHaveLength(0);
  });

  it('counts the appended response rules and the message toward the ceiling it sends under', async () => {
    const { res } = await brief();
    expect(res.status).toBe(200);
    const [input] = h.inputs;
    expect(input).toBeDefined();
    expect(estimate(input!.system) + estimate(input!.user)).toBeLessThanOrEqual(FINAL_INPUT_TOKEN_BUDGET);
  });
});

describe('the brief carries the response rules and keeps its evidence', () => {
  it('appends the same response rules the chat route sends', async () => {
    await brief();
    const { system, user } = h.inputs[0]!;
    expect(user).toBe('Generate my morning intelligence brief');
    expect(system).toMatch(/Never include notation tags like \[REMEMBER: \.\.\.\]/);
    expect(system).toContain('HARD RULES: EVIDENCE LIMITS AND INFRASTRUCTURE PRIVACY');
    expect(system).toContain('STRUCTURE YOUR RESPONSE EXACTLY AS:');
    expect(system).toContain('RECOMMENDED ACTIONS');
  });

  it('delivers the article passage with its provenance, as before', async () => {
    await brief();
    const { system } = h.inputs[0]!;
    expect(system).toContain(`excerpt: "${PASSAGE}"`);
    expect(system).toContain('source_name: Metro Wire');
    expect(system).toContain('url: https://wire.example/tanker');
    expect(system).toContain(`date: ${hoursAgo(2)}`);
  });
});

describe('internal notation never reaches the visible brief', () => {
  it('strips memory tags from the stream and the query log, keeping the SSE shape', async () => {
    h.providerText = 'OVERNIGHT SUMMARY\nTanker contract approved [Metro Wire, 2026-05-20].\n\n\n[REMEMBER: focus = Gauteng metros]\n[No memorable fact shared]';
    const { res, body } = await brief();
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/event-stream');
    const text = sseText(body);
    expect(text).toBe('OVERNIGHT SUMMARY\nTanker contract approved [Metro Wire, 2026-05-20].');
    expect(text).not.toMatch(/\[REMEMBER:|\[No memorable fact shared\]/);
    // Word and whitespace runs as separate text events, then one done event:
    // the delivery shape the dashboard parses, exactly as before.
    const events = sseEvents(body);
    expect(events.at(-1)).toEqual({ type: 'done', tokens_used: 7 });
    expect(events.slice(0, -1).every((e) => e.type === 'text' && (/^\s+$/.test(e.text ?? '') || !/\s/.test(e.text ?? '')))).toBe(true);
    // The logged preview is the visible text, not the raw generation.
    expect(h.inserted[0]).toMatchObject({ client_id: 'client-1', tokens_used: 7, model_used: 'offline' });
    expect(String(h.inserted[0]!.response_preview)).not.toMatch(/\[REMEMBER:/);
  });

  it('keeps the connection-issue fallback when every provider fails', async () => {
    h.providerThrows = true;
    const { res, body } = await brief();
    expect(res.status).toBe(200);
    expect(sseText(body)).toBe("I'm having a brief connection issue. Please try again in a moment.");
    expect(h.released).toEqual(['lease-1']);
  });
});
