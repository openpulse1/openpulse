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
import { POST as brief } from '@/app/api/agent/morning-brief/route';
import { stripMemoryNotation } from '@/lib/ai/agent-delivery';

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

describe('assembly failure never becomes an evidence-free paid request', () => {
  it.each([false, true])('refuses generation when assembly throws (history=%s)', async (history) => {
    h.build.mockImplementation(() => { throw new Error('Assembly unavailable'); });
    const response = await chat(request(history));
    expect(visible(await response.text())).toBe("I'm having trouble accessing the data right now. Please try again.");
    expect(h.generate).not.toHaveBeenCalled();
    expect(h.insert).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledExactlyOnceWith({ userId: 'user-1', clientId: 'client-1', token: 'lease' });
  });

  it('also refuses when only the final, non-trial assembly fails', async () => {
    h.build.mockReturnValueOnce('Evidence.').mockReturnValueOnce('Evidence.')
      .mockImplementation(() => { throw new Error('Final assembly unavailable'); });
    const response = await chat(request(true));
    await response.text();
    expect(h.build).toHaveBeenCalledTimes(3);
    expect(h.generate).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledTimes(1);
  });
});

describe('truncated internal notation is not visible content', () => {
  it.each(['REMEMBER:', 'MEMORY:', 'CLIENT:', 'FORGET:', 'No memorable fact shared'])(
    'removes an unterminated %s tag', (tag) => {
      expect(stripMemoryNotation(`Visible answer. [${tag} private value\nprivate continuation`)).toBe('Visible answer.');
    },
  );

  it('preserves citations and visible text after a complete tag', () => {
    expect(stripMemoryNotation('Report [Wire, 2026-09-15]. [MEMORY: private] More reporting.'))
      .toBe('Report [Wire, 2026-09-15].  More reporting.');
  });

  it.each(['chat', 'brief'] as const)('filters a truncated tag in the %s stream and query preview', async (route) => {
    h.generate.mockResolvedValue({ text: 'Visible answer. [REMEMBER: private tail', model: 'offline', tokensUsed: 5 });
    const response = route === 'chat' ? await chat(request()) : await brief();
    expect(visible(await response.text())).toBe('Visible answer.');
    await vi.waitFor(() => expect(h.insert).toHaveBeenCalledTimes(1));
    expect(h.insert.mock.calls[0]![0]).toMatchObject({ response_preview: 'Visible answer.', tokens_used: 5 });
  });
});
