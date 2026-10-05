import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';
import type { AgentContext } from '@/types';

// ---------------------------------------------------------------------------
// DOCUMENT PASSAGES ARE RECORDED THE WAY ARTICLE PASSAGES ARE.
//
// The excerpt-selection line records every article passage by id and length,
// so an answer's article claims can be checked against what was delivered.
// Knowledge chunks had no such record: a document answer could be verified
// only by guessing which stored chunks the search had returned. The knowledge
// selection line names each delivered chunk's document, its delivered length
// and a hash of its delivered text, and nothing of the text itself.
// ---------------------------------------------------------------------------

const CHUNK = 'The party will transfer full title deeds to beneficiaries of state-subsidised housing within five years. '.repeat(12);
const sha12 = (t: string) => createHash('sha256').update(t).digest('hex').slice(0, 12);

function context(over: Partial<AgentContext> = {}): AgentContext {
  return {
    client: { id: 'client-1', name: 'Client', plan: 'tier2' },
    client_memory: [], watchlist: [], recent_alerts: [], top_articles: [],
    pipeline_stats: { total_articles: 0, articles_last_24h: 0, active_feeds: 0 },
    context_window_date: '2026-05-20',
    ...over,
  } as AgentContext;
}

let logs: Array<[string, Record<string, unknown>]> = [];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { if (typeof a[0] === 'string') logs.push([a[0], a[1] as Record<string, unknown>]); });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

const selection = () => logs.filter(([m]) => m === '[agent-prompt] knowledge selection').map(([, v]) => v);

describe('knowledge selection diagnostics', () => {
  it.each([
    ['What did the Commission recommend about prosecuting the executives?', undefined, 180],
    ['What recommendations did the Commission make about this transaction?', undefined, 180],
    ['What does the report say about payment?', undefined, 300],
    ['What recommendations are in this manifesto?', ['Party 2026 Local Government Elections Manifesto'], 300],
  ] as const)('sets the answer budget without dropping the source recommendation: %s', (query, titles, expected) => {
    const source = 'The law enforcement agencies should undertake further investigations as may be necessary with a view to a possible prosecution.';
    let delivered: { maxWords: number; chunks: Array<{ text: string }> } | undefined;
    const prompt = buildSystemPrompt(context({
      user_query: query, is_document_grounded_query: true,
      manifesto_source_titles: titles ? [...titles] : undefined,
      knowledge_chunks: [{ document_name: titles?.[0] ?? 'Commission Report', chunk_text: source, source_type: titles ? 'manifesto' : 'report' }],
    }), [], 'query', 0, { onDocumentDelivery: d => { delivered = d; } });
    expect(delivered?.maxWords).toBe(expected);
    expect(delivered?.chunks[0].text).toBe(source);
    expect(prompt).toContain(source);
  });

  it('hashes the complete leading ordinary-document passages actually delivered', () => {
    const text = 'The invoice was never paid. '.repeat(100).trim();
    const prompt = buildSystemPrompt(context({
      user_query: 'What did the report say about payment?', is_document_grounded_query: true,
      knowledge_chunks: [{document_name: 'Payment Report', chunk_text: text, source_type: 'report'}],
    }), [], 'query');
    expect(prompt).toContain(text);
    expect(selection()[0].chunks).toEqual([{
      index: 0, document_name: 'Payment Report', delivered_chars: text.length, sha256_12: sha12(text),
    }]);
    expect(JSON.stringify(selection())).not.toContain('never paid');
  });
  it('records each delivered single-source passage with its complete text hash', () => {
    const prompt = buildSystemPrompt(context({
      user_query: 'What does the DA manifesto say about housing?',
      is_document_grounded_query: true, has_knowledge_base_evidence: true,
      knowledge_chunks: [
        { document_name: 'DA 2024 Election Manifesto', chunk_text: CHUNK, source_type: 'manifesto' },
        { document_name: 'DA 2024 Election Manifesto', chunk_text: 'Short section.', source_type: 'manifesto' },
      ],
    }), [], 'query');
    expect(prompt).toContain("OpenPulse's document-grounded intelligence analyst");
    const [line] = selection();
    expect(line).toMatchObject({ path: 'document' });
    const chunks = line!.chunks as Array<{ index: number; document_name: string; delivered_chars: number; sha256_12: string }>;
    expect(chunks).toHaveLength(2);
    // Leading single-source passages retain their qualifications within the existing full-chunk limit.
    const delivered = CHUNK.trim();
    expect(prompt).toContain(delivered);
    expect(chunks[0]).toEqual({ index: 0, document_name: 'DA 2024 Election Manifesto', delivered_chars: delivered.length, sha256_12: sha12(delivered) });
    expect(chunks[1]).toEqual({ index: 1, document_name: 'DA 2024 Election Manifesto', delivered_chars: 'Short section.'.length, sha256_12: sha12('Short section.') });
    // Content-free: no chunk text in the diagnostic.
    expect(JSON.stringify(line)).not.toContain('title deeds');
  });

  it('records the chunks that survive the supporting-material trim on the evidence path', () => {
    buildSystemPrompt(context({
      user_query: 'What is happening in Gauteng today?',
      knowledge_chunks: [{ document_name: 'Policy note', chunk_text: 'Background policy text.', source_type: 'report' }],
    }), [], 'query');
    const [line] = selection();
    expect(line).toMatchObject({ path: 'evidence' });
    expect(line!.chunks).toEqual([{ index: 0, document_name: 'Policy note', delivered_chars: 'Background policy text.'.length, sha256_12: sha12('Background policy text.') }]);
  });

  it('is silent for a quiet trial build', () => {
    buildSystemPrompt(context({ knowledge_chunks: [{ document_name: 'Policy note', chunk_text: 'Background.', source_type: 'report' }] }), [], 'query', 0, { quiet: true });
    expect(selection()).toEqual([]);
  });
});
