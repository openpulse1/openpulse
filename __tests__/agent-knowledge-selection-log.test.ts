import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSystemPrompt, FINAL_INPUT_TOKEN_BUDGET } from '@/lib/ai/agent-prompt';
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
  it('records each delivered chunk on the document path, hashed over the delivered (cut) text', () => {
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
    // The first chunk is cut to 1,000 characters plus an ellipsis; the hash is over what was delivered.
    const delivered = `${CHUNK.trim().slice(0, 1000).trim()}...`;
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

// The November logs retain sizes and counts, not the original passage text.
const extraChars = 616 * 4;
function novemberContext() {
  const article = (id: string, published_at: string) => ({
    id, published_at, title: 'News ' + id, source: 'Local news', source_type: 'news',
    sentiment_score: 0, entity_names: [], entity_mentions: [], excerpt: 'News detail. '.repeat(45),
  });
  return context({
    user_query: 'what is the latest on the madlanga commision',
    query_time_window_start: '2026-11-02T16:20:00Z',
    top_articles: Array.from({ length: 7 }, (_, i) => article('current-' + i, '2026-11-04T06:00:00Z')),
    relevant_historical_articles: Array.from({ length: 10 }, (_, i) => ({
      ...article('older-' + i, '2026-10-01T06:00:00Z'), match_reason: 'historical',
    })),
    recent_narratives: Array.from({ length: 10 }, (_, i) => ({
      entity_name: 'Subject ' + i, shift_type: 'volume', magnitude: 2, source_count: 4,
      narrative_tag: 'Local reporting', detected_at: '2026-11-04T06:00:00Z',
    })),
    proxy_risk_candidates: Array.from({ length: 10 }, (_, i) => ({
      entity_name: 'Subject ' + i, signal_type: 'volume', confidence: 'LOW',
      timestamp: '2026-11-04T06:00:00Z', evidence: 'Local news. '.repeat(41), reason: 'Coverage increased',
    })),
    knowledge_chunks: Array.from({ length: 10 }, (_, i) => ({
      document_name: 'Statement ' + (i + 1), chunk_text: 'Commission record. '.repeat(60),
      question_relevant: false,
    })),
    pmg_records: Array.from({ length: 6 }, (_, i) => ({
      document_name: 'Meeting ' + i, content_type: 'meeting', committee_name: null,
      published_at: null, source_url: null, source_attribution: 'PMG', chunk_text: 'Minutes. '.repeat(105),
    })),
  });
}

const budget = () => logs.find(([m]) => m === '[agent-prompt] prompt budget')?.[1];
describe('question evidence budget', () => {
  it('keeps the first six retrievals even when none matches the spelling of the question', () => {
    const result = buildSystemPrompt(novemberContext(), [], 'query', extraChars);
    expect(budget()).toMatchObject({
      question_chunks_kept: 6, question_chunks_dropped: 0, question_chunk_drop_reason: null,
      supporting_removed_for_budget: 8, final_input_estimated_tokens: Math.ceil(result.length / 4) + 616,
    });
    expect(result).toContain('knowledge_chunk_count=6; pmg_record_count=2');
    expect(result.match(/\[Statement \d+\]/g)).toEqual([1, 2, 3, 4, 5, 6].map(i => `[Statement ${i}]`));
    expect(Math.ceil(result.length / 4) + 616).toBeLessThan(FINAL_INPUT_TOKEN_BUDGET);
  });

  it('uses the lexical flag only for equal ranks at the protection boundary', () => {
    const ctx = novemberContext();
    const chunks = ctx.knowledge_chunks!.map((chunk, i) => ({
      ...chunk, retrieval_rank: i === 6 ? 6 : i + 1, question_relevant: i >= 6,
    }));
    const result = buildSystemPrompt({ ...ctx, knowledge_chunks: [] }, chunks, 'query');
    expect(result.match(/\[Statement \d+\]/g)).toEqual([1, 2, 3, 4, 5, 7].map(i => `[Statement ${i}]`));
  });

  it.each([1, 300])('drops the lowest ranks when the complete input exceeds the ceiling by %i tokens', excess => {
    const ctx = context({ knowledge_chunks: novemberContext().knowledge_chunks });
    const base = buildSystemPrompt(ctx, [], 'query', 0, { quiet: true });
    const extra = (FINAL_INPUT_TOKEN_BUDGET - Math.ceil(base.length / 4) + excess) * 4 - 1;
    const result = buildSystemPrompt(ctx, [], 'query', extra);
    const total = Math.ceil(result.length / 4) + Math.ceil(extra / 4);
    const kept = excess === 1 ? 5 : 4;
    expect(total).toBeLessThanOrEqual(FINAL_INPUT_TOKEN_BUDGET);
    expect(result.match(/\[Statement \d+\]/g)).toEqual(
      Array.from({ length: kept }, (_, i) => `[Statement ${i + 1}]`));
    expect(result).toContain(`${10 - kept} supporting knowledge or parliamentary records were removed`);
    expect(budget()).toMatchObject({
      question_chunks_kept: kept, question_chunks_dropped: 6 - kept,
      question_chunk_drop_reason: 'hard_ceiling', final_input_estimated_tokens: total,
    });
  });
});
