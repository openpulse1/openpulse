import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildKnowledgeRows,
  createFakeKnowledgeClient,
  type CorpusPassage,
} from './document-retrieval-harness';
import { installNetworkTrap, networkAttempts } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// MANIFESTO PASSAGE SELECTION
//
// A question naming one party's manifesto is answered first by that
// manifesto's own chunks. Once a manifesto is complete (18 to 140 chunks
// rather than a handful), most of its chunks carry generic manifesto
// vocabulary. The passage that states the question's topic must still be
// delivered, while source selection, comparison alternation and class filters
// keep their behaviour. A question whose remaining words are only party names
// and manifesto framing promotes nothing; leftover words such as "main" in
// "What are the main proposals" are read as a topic and can reorder the
// passages. Reproduced live on 2026-09-24: "What does the
// Al Jama-ah manifesto say about Muslim marriages?" returned six Al Jama-ah
// chunks, none about marriages.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({
  current: null as null | { from: (t: string) => unknown; rpc: (n: string, a: Record<string, unknown>) => unknown },
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: (table: string) => h.current!.from(table),
    rpc: (name: string, args: Record<string, unknown>) => h.current!.rpc(name, args),
  }),
}));
vi.mock('@/lib/knowledge/embed', async () => {
  const harness = await import('./document-retrieval-harness');
  return { embedText: async (text: string) => harness.suppliedVector(text) };
});
vi.mock('@/lib/knowledge/extract-keywords', () => ({
  extractKeywords: async () => {
    throw new Error('UNEXPECTED_KEYWORD_EXTRACTION');
  },
}));

import { searchKnowledgeBaseHybrid } from '@/lib/knowledge/search';

const AL_JAMAAH = 'Al Jama-ah 2024 Election Manifesto';
const ANC = 'ANC 2024 Election Manifesto';
const DEPTH = 6;

/** Long, generic manifesto prose: the vocabulary most chunks of a complete
 *  manifesto share. Deliberately free of the topics asked about below. */
function generic(party: string, index: number): string {
  const sentence =
    `${party} sets out its plan and policy commitments to deliver economic growth, jobs, education, ` +
    `health, service delivery, energy, water and housing, with clean governance, law enforcement, ` +
    `border policing and action against corruption as priorities for section ${index}.`;
  return Array.from({ length: 9 }, () => sentence).join(' ');
}

/** A substantive passage that states one topic, with little generic vocabulary. */
function topical(statement: string): string {
  const filler = 'Our members and their families have raised this matter with us in every community we serve.';
  return [statement, ...Array.from({ length: 16 }, () => filler)].join(' ');
}

const MARRIAGES = 'One of the critical Bills we fought for was the Registration of Muslim Marriages, so that the Muslim community can enjoy important rights on equal footing with everyone else.';
const AL_JAMAAH_CRIME = 'Al Jama-ah will fight crime in every neighbourhood by supporting community patrols and victims.';
const ANC_CRIME = 'The ANC will reduce violent crime by strengthening detective services and community policing forums.';

function passage(source: string, index: number, content: string): CorpusPassage {
  return {
    id: `${source}-${index}`, source_title: source, document_type: 'manifesto', chunk_index: index,
    origin: 'synthetic', full_chunk_sha256: '0'.repeat(64), excerpt_offset: 0,
    created_at: `2026-09-23T20:00:00.${String(index).padStart(3, '0')}Z`, content,
  };
}

/** Two complete manifestos: twelve chunks each, one topical chunk per topic. */
function corpus(): CorpusPassage[] {
  const doc = (source: string, topicAt: Record<number, string>) =>
    Array.from({ length: 12 }, (_, i) => passage(source, i, topicAt[i] ? topical(topicAt[i]) : generic(source, i)));
  return [
    ...doc(AL_JAMAAH, { 2: MARRIAGES, 9: AL_JAMAAH_CRIME }),
    ...doc(ANC, { 7: ANC_CRIME }),
  ];
}

beforeEach(() => {
  installNetworkTrap();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  h.current = createFakeKnowledgeClient(buildKnowledgeRows(corpus())).client;
});
afterEach(() => {
  expect(networkAttempts()).toEqual([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const delivered = (results: Array<{ source: string; chunk_index?: number | null; content: string }>, source: string, index: number, evidence: string) =>
  results.some((r) => r.source === source && r.chunk_index === index && r.content.includes(evidence));

describe('a named manifesto delivers the passage that states the topic', () => {
  it('Al Jama-ah on Muslim marriages: the marriages passage is delivered, not only generic chunks', async () => {
    const response = await searchKnowledgeBaseHybrid(
      'What does the Al Jama-ah manifesto say about Muslim marriages?', DEPTH, 'Al Jama-ah Muslim marriages'
    );
    expect(delivered(response.results, AL_JAMAAH, 2, 'Registration of Muslim Marriages')).toBe(true);
    // Source selection is unchanged: only the named manifesto answers.
    expect(new Set(response.results.map((r) => r.source))).toEqual(new Set([AL_JAMAAH]));
    expect(response.results.length).toBeLessThanOrEqual(DEPTH);
  });

  it('the topical passage leads the named manifesto, ahead of generic vocabulary, length and position', async () => {
    const response = await searchKnowledgeBaseHybrid(
      'What does the Al Jama-ah manifesto say about Muslim marriages?', DEPTH, 'Al Jama-ah Muslim marriages'
    );
    expect(response.results[0]).toMatchObject({ source: AL_JAMAAH, chunk_index: 2 });
  });
});

describe('topic words count only as whole words', () => {
  const EFF = 'EFF 2024 Election Manifesto';

  /** Generic chunks, eight of which also contain a word that merely embeds
   *  the topic: more than the whole depth if embedded words counted. */
  function collisionCorpus(embedded: string[], topicAt: number, statement: string): CorpusPassage[] {
    return Array.from({ length: 12 }, (_, i) => {
      if (i === topicAt) return passage(EFF, i, topical(statement));
      const word = embedded[i % embedded.length];
      return passage(EFF, i, i < 8 ? `${generic(EFF, i)} Our ${word} agenda continues.` : generic(EFF, i));
    });
  }
  const use = (rows: CorpusPassage[]) => {
    h.current = createFakeKnowledgeClient(buildKnowledgeRows(rows)).client;
  };

  it('VAT is not matched inside private, innovation or motivated', async () => {
    use(collisionCorpus(
      ['private', 'innovation', 'motivated', 'cultivated', 'elevated', 'renovated', 'salvation'],
      10, 'The EFF government will reduce VAT to 14% on all basic goods.'
    ));
    const response = await searchKnowledgeBaseHybrid('What does the EFF manifesto say about VAT?', DEPTH, 'EFF VAT');
    expect(delivered(response.results, EFF, 10, 'reduce VAT to 14%')).toBe(true);
    expect(response.results[0]).toMatchObject({ source: EFF, chunk_index: 10 });
  });

  it('the phrase "land tax" is not matched inside "mainland taxation"', async () => {
    use(collisionCorpus(
      ['mainland taxation'],
      10, 'An EFF government will introduce a land tax on unused and speculative holdings.'
    ));
    const response = await searchKnowledgeBaseHybrid('What does the EFF manifesto say about land tax?', DEPTH, 'EFF land tax');
    expect(delivered(response.results, EFF, 10, 'introduce a land tax')).toBe(true);
    expect(response.results[0]).toMatchObject({ source: EFF, chunk_index: 10 });
  });
});

describe('behaviour that must not change', () => {
  it('a question with no topic promotes no particular passage', async () => {
    const response = await searchKnowledgeBaseHybrid('What is in the Al Jama-ah manifesto?', DEPTH, 'Al Jama-ah manifesto');
    expect(new Set(response.results.map((r) => r.source))).toEqual(new Set([AL_JAMAAH]));
    // With no topic, the generic ranking decides: neither short topical chunk leads.
    expect([2, 9]).not.toContain(response.results[0].chunk_index);
  });

  it('a comparison keeps both named sources in alternation, each with its own topical passage', async () => {
    const response = await searchKnowledgeBaseHybrid(
      'Compare the Al Jama-ah and ANC manifestos on crime', DEPTH, 'Al Jama-ah ANC crime'
    );
    const sources = response.results.map((r) => r.source);
    expect(sources.filter((s) => s === AL_JAMAAH)).toHaveLength(3);
    expect(sources.filter((s) => s === ANC)).toHaveLength(3);
    expect(delivered(response.results, AL_JAMAAH, 9, 'fight crime')).toBe(true);
    expect(delivered(response.results, ANC, 7, 'reduce violent crime')).toBe(true);
  });

  it('a class filter still bounds the manifesto path', async () => {
    const response = await searchKnowledgeBaseHybrid(
      'What does the Al Jama-ah manifesto say about Muslim marriages?', DEPTH, 'Al Jama-ah Muslim marriages',
      { documentTypes: ['legislation'] }
    );
    expect(response.results).toEqual([]);
  });
});
