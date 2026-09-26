import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { installNetworkTrap, networkAttempts, makeSupabase, type SynthArticle, type Ev } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// STEP 1B — what the provider is ACTUALLY sent.
//
// The baseline measures the system prompt. This measures the whole request:
// system prompt plus user message plus conversation history plus any appended
// policy or memory block. Both providers are stubbed and record their input;
// no model, database, embedding or network call occurs.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({
  captured: [] as Array<{ provider: string; system: string; user: string }>,
  deepseekThrows: null as Error | null,
}));

vi.mock('@/lib/ai/gemini', () => ({
  GEMINI_MODEL: 'stub-gemini',
  isRetryableGeminiError: () => true,
  callGemini: async (system: string, user: string) => {
    h.captured.push({ provider: 'gemini', system, user });
    return 'Stubbed fallback answer.';
  },
}));
vi.mock('@/lib/ai/deepseek', async (original) => ({
  ...await original<typeof import('@/lib/ai/deepseek')>(),
  callDeepSeek: async (system: string, user: string) => {
    h.captured.push({ provider: 'deepseek', system, user });
    if (h.deepseekThrows) throw h.deepseekThrows;
    return { text: 'Stubbed answer.', model: 'deepseek-test', tokensUsed: 25 };
  },
}));

import { buildAgentContext } from '@/lib/ai/agent-context';
import { buildSystemPrompt, wrapUntrustedContext } from '@/lib/ai/agent-prompt';
import { generatePulseAnswer } from '@/lib/ai/pulse-provider';

vi.mock('@/lib/knowledge/search', async (io) => {
  const actual = await io<typeof import('@/lib/knowledge/search')>();
  return {
    ...actual,
    searchKnowledgeBaseHybrid: async () => ({
      results: [], sources: [], vectorAttempted: false, keywordFallbackUsed: true, sourceTitleFallbackUsed: false,
    }),
    searchPmgContent: async () => [],
  };
});
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async (q: string) => q }));

const NOW = Date.parse('2026-09-05T10:00:00.000Z');
let seq = 0;
function art(over: Partial<SynthArticle> & { ev: Ev; host?: string }): SynthArticle {
  seq += 1;
  const t = new Date(NOW - 3_600_000).toISOString();
  return {
    id: `p-${seq}`, title: over.title ?? 'Report', content: 'Body.',
    source_name: over.source_name ?? 'Source', platform: 'rss',
    published_at: t, created_at: t,
    url: `https://${over.host ?? 'pub.example'}/a/${over.ev}`,
    issue_categories: [], dominant_themes: [], entity_mentions: [], province_tags: [],
    ev: over.ev,
  };
}

/** Mirrors the message assembly in app/api/agent/chat/route.ts:373-381 so the
 *  captured request matches what the route would really send. */
function assembleUserMessage(
  sessionHistory: Array<{ role: string; content: string }>,
  conversationHistory: Array<{ role: string; content: string }>,
  messageText: string,
): string {
  const messages = [
    ...sessionHistory.map((m) => ({ role: m.role, content: m.content })),
    ...conversationHistory.map((m) => ({ role: m.role, content: m.content })),
    { role: 'user', content: messageText },
  ];
  return messages.map((m) => `${m.role}: ${m.content}`).join('\n');
}

beforeEach(() => {
  installNetworkTrap();
  h.captured = []; h.deepseekThrows = null; seq = 0;
  vi.useFakeTimers(); vi.setSystemTime(NOW);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('final provider request', () => {
  it('carries the system prompt, history and current message, and nothing from another client', async () => {
    const { client } = makeSupabase({
      clientId: 'client-A',
      clients: [
        { id: 'client-A', name: 'Alpha Consulting' },
        { id: 'client-B', name: 'Beta Rivals' },
      ],
      articles: [art({ ev: 'PR-1', title: 'Coalition talks continue' })],
      entities: [{ id: 'ent-anc', name: 'ANC' }],
      watchlist: [
        { client_id: 'client-A', entity_id: 'ent-anc', name: 'ANC' },
        { client_id: 'client-B', entity_id: 'ent-x', name: 'BETA-PRIVATE-ENTITY' },
      ],
      memory: [
        { client_id: 'client-A', memory_key: 'focus', memory_value: 'Gauteng metros' },
        { client_id: 'client-B', memory_key: 'secret', memory_value: 'BETA-PRIVATE-MEMO' },
      ],
    });

    const context = await buildAgentContext('client-A', 'What is happening with the ANC?', client as never);
    const base = buildSystemPrompt(context, [], 'query');
    // The route appends client memory as an untrusted, nonce-bound block.
    const systemPrompt = base + wrapUntrustedContext('CLIENT_INTELLIGENCE_PROFILE', 'focus: Gauteng metros');

    const sessionHistory = [{ role: 'user', content: 'Tell me about coalitions' },
                            { role: 'assistant', content: 'Earlier answer about coalitions.' }];
    const conversationHistory = [{ role: 'user', content: 'And the ANC specifically?' }];
    const userMessageText = assembleUserMessage(sessionHistory, conversationHistory, 'What is happening with the ANC?');

    await generatePulseAnswer(systemPrompt, userMessageText);

    expect(h.captured).toHaveLength(1);
    const req = h.captured[0]!;
    expect(req.provider).toBe('deepseek');

    // System side: evidence, policy and the appended memory block.
    expect(req.system).toContain('/a/PR-1');
    expect(req.system).toContain('DATA LIMITATIONS');
    expect(req.system).toMatch(/<<<OPENPULSE_UNTRUSTED_CONTEXT:CLIENT_INTELLIGENCE_PROFILE:[0-9a-f-]+:BEGIN>>>/);
    expect(req.system).toContain('focus: Gauteng metros');

    // User side: full history in order, current message last.
    expect(req.user).toContain('user: Tell me about coalitions');
    expect(req.user).toContain('assistant: Earlier answer about coalitions.');
    expect(req.user).toContain('user: And the ANC specifically?');
    expect(req.user.trimEnd().endsWith('user: What is happening with the ANC?')).toBe(true);

    // Tenant isolation holds across the WHOLE request, not just the context.
    const whole = `${req.system}\n${req.user}`;
    expect(whole).not.toContain('BETA-PRIVATE-ENTITY');
    expect(whole).not.toContain('BETA-PRIVATE-MEMO');
    expect(whole).not.toContain('Beta Rivals');

    expect(networkAttempts()).toEqual([]);
  });

  it('reports the estimated request size across both halves', async () => {
    const { client } = makeSupabase({ articles: [art({ ev: 'PR-2' })] });
    const context = await buildAgentContext('client-1', 'routine question', client as never);
    const system = buildSystemPrompt(context, [], 'query');
    const user = assembleUserMessage([], [], 'routine question');
    await generatePulseAnswer(system, user);

    const req = h.captured[0]!;
    const est = Math.ceil(req.system.length / 4) + Math.ceil(req.user.length / 4);
    process.stdout.write(
      `\n  PROVIDER REQUEST\n` +
      `      system tokens        ~${Math.ceil(req.system.length / 4)} (estimate: chars/4)\n` +
      `      user tokens          ~${Math.ceil(req.user.length / 4)} (estimate: chars/4)\n` +
      `      total                ~${est} (estimate)\n`);
    expect(est).toBeGreaterThan(Math.ceil(req.system.length / 4));
  });

  it('falls back to the second provider without any network attempt', async () => {
    h.deepseekThrows = new Error('stubbed deepseek outage');
    const { client } = makeSupabase({ articles: [art({ ev: 'PR-3' })] });
    const context = await buildAgentContext('client-1', 'routine question', client as never);
    const system = buildSystemPrompt(context, [], 'query');
    const user = assembleUserMessage([], [], 'routine question');

    const { text: answer } = await generatePulseAnswer(system, user);

    expect(answer).toBe('Stubbed fallback answer.');
    expect(h.captured.map((c) => c.provider)).toEqual(['deepseek', 'gemini']);
    // Both halves reached the fallback unchanged.
    expect(h.captured[1]!.system).toBe(h.captured[0]!.system);
    expect(h.captured[1]!.user).toBe(h.captured[0]!.user);
    expect(networkAttempts()).toEqual([]);
  });
});
