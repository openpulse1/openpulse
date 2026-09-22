import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installNetworkTrap, makeSupabase, type SynthArticle, type Ev } from './agent-eval/harness';

vi.mock('@/lib/knowledge/search', async (original) => ({
  ...await original<typeof import('@/lib/knowledge/search')>(),
  searchKnowledgeBaseHybrid: async () => ({
    results: [], sources: [], vectorAttempted: false,
    keywordFallbackUsed: false, sourceTitleFallbackUsed: false,
  }),
  searchPmgContent: async () => [],
}));
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async (q: string) => q }));

import { buildAgentContext } from '@/lib/ai/agent-context';
import { buildSystemPrompt, FINAL_INPUT_TOKEN_BUDGET } from '@/lib/ai/agent-prompt';

const NOW = Date.parse('2026-05-20T09:00:00Z');
const PASSAGE = 'A councillor said the Gauteng municipality should repair leaking pipes. '
  + 'She asked residents for a two-year mandate. The report does not assess whether the promise is achievable.';
const article: SynthArticle = {
  id: 'campaign-example', ev: 'campaign-example' as Ev,
  title: 'Gauteng municipal campaign covers water repairs',
  content: PASSAGE, summary: null, source_name: 'Example Wire', platform: 'rss',
  published_at: '2026-05-20T08:00:00Z', created_at: '2026-05-20T08:00:00Z',
  url: 'https://news.example/campaign', province_tags: ['gauteng'],
  issue_categories: [], dominant_themes: [], entity_mentions: [],
};

async function assemble(query: string, type: 'query' | 'morning_brief' | 'weekly_summary' = 'query') {
  const { client } = makeSupabase({ articles: [article], entities: [] });
  const context = await buildAgentContext('client-1', query, client as never);
  return buildSystemPrompt(context, [], type, 1_000);
}

beforeEach(() => {
  installNetworkTrap();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// These inspect the assembled contract. No generated answer is simulated as
// proof of compliance, and the observed acceptance answers are not fixtures.
describe('reporting and follow-up instructions', () => {
  it.each([
    'What municipal issues are being reported in Gauteng today?',
    'What else was reported about that municipal issue in Gauteng today?',
  ])('does not command unsolicited synthesis: %s', async (query) => {
    const prompt = await assemble(query);
    expect(prompt).not.toContain('- Connect dots the client has not connected');
    expect(prompt).toContain('Only when analysis is requested');
    expect(prompt).toContain('label supported inferences as analysis, not source statements');
    expect(prompt).toContain('gets the reporting and nothing else');
    expect(prompt).toContain(PASSAGE);
    expect(prompt).toContain('source_name: Example Wire');
    expect(prompt).toContain('url: https://news.example/campaign');
    expect(Math.ceil(prompt.length / 4) + 250).toBeLessThanOrEqual(FINAL_INPUT_TOKEN_BUDGET);
  });

  it('distinguishes remembering an answer from corroborating its claims', async () => {
    const prompt = await assemble('What else was reported about that municipal issue in Gauteng today?');
    expect(prompt).toContain('Use prior answers to resolve follow-up references, not as evidence');
    expect(prompt).toContain('Missing current support does not make an earlier claim false');
    expect(prompt).toContain('Correct only errors demonstrated by rendered evidence and relevant to this request');
    expect(prompt).toContain('That claim is not supported by the retrieved OpenPulse context.');
    expect(prompt).toContain('a headline is a pointer, not the report');
  });

  it.each(['morning_brief', 'weekly_summary'] as const)('retains the requested %s workflow', async (type) => {
    const prompt = await assemble('Analyse the Gauteng municipal campaign', type);
    expect(prompt).toContain('Only when analysis is requested');
    expect(prompt).toContain(type === 'morning_brief' ? 'RECOMMENDED ACTIONS' : 'WEEKLY INTELLIGENCE DIGEST');
    expect(prompt).toContain(PASSAGE);
  });
});
