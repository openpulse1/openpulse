import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  build: vi.fn(), generate: vi.fn(), release: vi.fn(), insert: vi.fn(),
}));
vi.mock('@/lib/auth/get-client', () => ({
  getCurrentClientOrThrow: async () => ({ id: 'client-1', userId: 'user-1', plan: 'tier2' }),
  handleAuthError: () => new Response(null, { status: 401 }),
}));
vi.mock('@/lib/redis/paid-usage-guard', () => ({
  acquirePaidUsage: async () => ({ ok: true, token: 'lease' }),
  releasePaidUsage: h.release,
}));
vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => ({ from: () => ({ insert: h.insert }) }),
}));
vi.mock('@/lib/ai/agent-context', () => ({
  buildAgentContext: async () => ({}),
  loadClientMemory: async () => '',
  loadAgentSession: async () => ({ messages: [], unavailable: false }),
  appendAgentSession: async () => ({ ok: true }),
  updateClientPreferences: async () => {},
  // No message in this file asks for one position of an earlier list, so the
  // route's pre-lease positional read never runs here.
  asksForOnePosition: () => false,
}));
vi.mock('@/lib/ai/agent-prompt', async (original) => ({
  ...await original<typeof import('@/lib/ai/agent-prompt')>(),
  buildSystemPrompt: h.build,
}));
vi.mock('@/lib/knowledge/search', () => ({ CANONICAL_KNOWLEDGE_SOURCE_TITLES: [] }));
vi.mock('@/lib/ai/agent-data-lifecycle', () => ({ persistGroundedMemories: async () => {} }));
vi.mock('@/lib/ai/pulse-provider', () => ({ generatePulseAnswer: h.generate }));

import { POST as chat } from '@/app/api/agent/chat/route';

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected network request'); }));
  for (const method of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  h.build.mockReturnValue('Rendered supporting evidence.');
  h.generate.mockResolvedValue({ text: 'Visible answer.', model: 'offline', tokensUsed: 5 });
  h.insert.mockResolvedValue({ error: null });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const request = (history = false) => new NextRequest('https://app.test/api/agent/chat', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    message: 'What municipal issues were reported in Gauteng today?',
    conversation_history: history ? [{ role: 'assistant', content: 'Previous statement.' }] : [],
  }),
});
const visible = (body: string) => body.split('\n').filter((l) => l.startsWith('data: '))
  .map((l) => JSON.parse(l.slice(6)) as { type: string; text?: string })
  .filter((e) => e.type === 'text').map((e) => e.text).join('');

describe('stream delivery boundaries', () => {
  it('records paid usage once when the reader disconnects after the first chunk', async () => {
    h.generate.mockResolvedValue({ text: 'Supported municipal answer. '.repeat(40), model: 'offline', tokensUsed: 83 });
    const response = await chat(request());
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    await reader.cancel('client disconnected');
    await vi.waitFor(() => expect(h.insert).toHaveBeenCalledTimes(1), { timeout: 250 });
    expect(h.insert.mock.calls[0]![0]).toMatchObject({ model_used: 'offline', tokens_used: 83 });
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  it('preserves unicode and whitespace with one final event and one usage record', async () => {
    const answer = 'eThekwini — café 🌍\n\nWater services: “safe and reliable”.';
    h.generate.mockResolvedValue({ text: answer, model: 'offline', tokensUsed: 31 });
    const response = await chat(request());
    const chunks: Uint8Array[] = [];
    const reader = response.body!.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const decoder = new TextDecoder();
    let body = '';
    for (const chunk of chunks) for (const byte of chunk) body += decoder.decode(Uint8Array.of(byte), { stream: true });
    body += decoder.decode();
    expect(visible(body)).toBe(answer);
    const events = body.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    expect(events.filter(event => event.type === 'done')).toEqual([{ type: 'done', tokens_used: 31 }]);
    await vi.waitFor(() => expect(h.insert).toHaveBeenCalledTimes(1));
    expect(h.release).toHaveBeenCalledTimes(1);
  });
});
