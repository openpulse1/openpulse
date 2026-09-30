/** Opt-in candidate-code acceptance: real public knowledge retrieval and answer
 * provider; isolated tenant/auth/usage/persistence fixtures. Never a deployed
 * application or authentication acceptance claim. */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { beforeAll, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { makeSupabase } from './agent-eval/harness';

const h = vi.hoisted(() => ({ client: null as unknown, captured: [] as Array<{ system: string; user: string; text: string; model: string }> }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.client }));
vi.mock('@/lib/auth/get-client', () => ({
  getCurrentClientOrThrow: async () => ({ id: 'acceptance-fixture', userId: 'acceptance-fixture', plan: 'tier2' }),
  handleAuthError: () => new Response('Unauthorized', { status: 401 }),
}));
vi.mock('@/lib/redis/paid-usage-guard', () => ({ acquirePaidUsage: async () => ({ ok: true, token: 'acceptance-fixture' }), releasePaidUsage: async () => {} }));
vi.mock('@/lib/ai/agent-context', async original => ({
  ...await original<typeof import('@/lib/ai/agent-context')>(),
  appendAgentSession: async () => ({ ok: true, duplicate: false }), updateClientPreferences: async () => {},
}));
vi.mock('@/lib/ai/agent-data-lifecycle', () => ({ persistGroundedMemories: async () => {} }));
vi.mock('@/lib/ai/pulse-provider', async original => {
  const actual = await original<typeof import('@/lib/ai/pulse-provider')>();
  return { generatePulseAnswer: async (system: string, user: string) => {
    const result = await actual.generatePulseAnswer(system, user);
    h.captured.push({ system, user, text: result.text, model: result.model });
    return result;
  } };
});
import { POST } from '@/app/api/agent/chat/route';

const enabled = process.env.MANIFESTO_LIVE_ACCEPTANCE === '1';
beforeAll(() => {
  if (!enabled) return;
  process.loadEnvFile('.env.local');
  h.client = makeSupabase({ articles: [], clientId: 'acceptance-fixture' }).client;
});
it.skipIf(!enabled)('27 reviewed passages through candidate retrieval, context, provider and response stream', async () => {
  const cases: Array<{ id: string; query: string; expectSource: string; anchor: string }> = JSON.parse(readFileSync(process.env.MANIFESTO_ACCEPTANCE_CASES!, 'utf8'));
  expect(cases).toHaveLength(27);
  const output = process.env.MANIFESTO_ACCEPTANCE_OUT!;
  mkdirSync(output, { recursive: true });
  const checks: unknown[] = [];
  for (const c of cases) {
    h.captured = [];
    const response = await POST(new NextRequest('https://acceptance.invalid/api/agent/chat', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: c.query }),
    }));
    const stream = await response.text();
    const input = h.captured[0];
    const result = { ...c, status: response.status, captured: input ?? null, stream,
      sourceDelivered: input?.system.includes(c.expectSource) ?? false,
      anchorDelivered: input?.system.toLowerCase().includes(c.anchor.toLowerCase()) ?? false,
      answerNamesCycle: /2026/.test(input?.text ?? ''),
    };
    writeFileSync(`${output}/${c.id}.json`, JSON.stringify(result, null, 2));
    checks.push({ id: c.id, status: result.status, sourceDelivered: result.sourceDelivered, anchorDelivered: result.anchorDelivered, answerNamesCycle: result.answerNamesCycle });
    writeFileSync(`${output}/summary.json`, JSON.stringify(checks, null, 2));
    // Keep every case's evidence even when one fails, to expose all gaps.
    expect.soft(response.status, c.id).toBe(200);
    expect.soft(result.sourceDelivered, `${c.id} source`).toBe(true);
    expect.soft(result.anchorDelivered, `${c.id} passage`).toBe(true);
    expect.soft(result.answerNamesCycle, `${c.id} cycle`).toBe(true);
  }
}, 900_000);
