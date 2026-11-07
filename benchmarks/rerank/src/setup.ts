import net from 'node:net';
import { vi } from 'vitest';
import { fallbackKeywords } from './pools';

// Retrieval dependencies the benchmark never exercises: no knowledge search, no
// provider. Keyword extraction is the production fallback, deterministically.
vi.mock('@/lib/knowledge/search', async (io) => ({
  ...await io<typeof import('@/lib/knowledge/search')>(),
  searchKnowledgeBaseHybrid: async () => ({ results: [], sources: [] }),
  searchPmgContent: async () => [],
}));
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async (q: string) => fallbackKeywords(q) }));
vi.mock('@/lib/ai/qwen', () => ({ callQwen: async () => { throw new Error('PROVIDER_CALL_IN_BENCHMARK'); } }));

// OFFLINE GUARD. Unless the live gate is explicitly opened, no TCP connection
// may be attempted by anything in the process — the AWS SDK, a stray fetch or
// a misconfigured client alike. Opening the gate is not sufficient on its own:
// the live stage still requires the agreement preflight and the spend ledger.
if (process.env.RERANK_LIVE !== '1') {
  const refuse = () => { throw new Error('OFFLINE_VIOLATION: a network connection was attempted'); };
  net.Socket.prototype.connect = refuse as never;
  globalThis.fetch = refuse as never;
}
