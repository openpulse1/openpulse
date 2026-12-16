import { z } from 'zod';
import { KNOWLEDGE_DOCUMENT_TYPES, type KnowledgeDocumentType } from './document-types';
import { validateCitationBinding } from './hydrate-citations';
import { UUID } from './index-search';

const endpoint = 'https://srch-openpulse-prod.search.windows.net/indexes/knowledge/docs/search?api-version=2026-04-01';
const scope = 'https://search.azure.com/.default';
export const INDEX_TIMEOUT_MS = 1500;
const hit = z.object({
  id: z.string().regex(UUID), parent_document_id: z.string().nullish(), title: z.string().nullable(), source_title: z.string().nullable(),
  content: z.string().regex(/\S/), document_type: z.enum(KNOWLEDGE_DOCUMENT_TYPES),
  classification_status: z.enum(['accepted', 'review']), chunk_index: z.int().nonnegative(),
  source_url: z.string().nullable(), source_author: z.string().nullable(),
  published_at: z.iso.datetime({ offset: true }).nullable(),
  page_start: z.int().positive().nullable(), page_end: z.int().positive().nullable(),
  source_provenance: z.string().nullable(), '@search.score': z.number().nonnegative(),
});
const select = Object.keys(hit.shape).filter(k => k !== '@search.score').join(',');
type Failure = 'timeout' | 'auth' | 'http' | 'transport' | 'bad_response' | 'empty';
export class IndexFailure extends Error {
  constructor(readonly reason: Failure) { super('INDEX_' + reason.toUpperCase()); }
}

let identity: import('@azure/identity').ManagedIdentityCredential | undefined;
async function managedToken(signal: AbortSignal) {
  const { ManagedIdentityCredential } = await import('@azure/identity');
  signal.throwIfAborted();
  identity ??= new ManagedIdentityCredential();
  return (await identity.getToken(scope, { abortSignal: signal })).token;
}

function parseHits(body: unknown, limit: number, types: KnowledgeDocumentType[] | null) {
  const { value } = z.object({ value: z.array(hit).max(limit) }).parse(body);
  const seen = new Set<string>();
  return value.map((doc, rank) => {
    if (seen.has(doc.id) || !(doc.source_title || doc.title) || (types && !types.includes(doc.document_type))) {
      throw new IndexFailure('bad_response');
    }
    seen.add(doc.id);
    const source_provenance = validateCitationBinding({
      ...doc, source_provenance: doc.source_provenance === null ? null : JSON.parse(doc.source_provenance),
    }, doc.content);
    return { ...doc, source_title: doc.source_title || doc.title, source_provenance,
      vector_rank: rank + 1, rrf_score: doc['@search.score'], matched_by: 'hybrid' };
  });
}

/** Shared R0 and application hybrid leg. No model calls or silent substitution
 * here. The application owns fallback and the harness must surface failures. */
export async function queryKnowledgeIndex(query: string, embedding: number[], limit = 10,
  types: KnowledgeDocumentType[] | null = null, getToken = managedToken) {
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), INDEX_TIMEOUT_MS);
  const timeout = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(new IndexFailure('timeout')), { once: true });
  });
  async function request() {
    const token = await getToken(signal).catch(() => { throw new IndexFailure('auth'); });
    signal.throwIfAborted();
    if (!token?.trim()) throw new IndexFailure('auth');
    const filter = ["classification_status ne 'rejected'"];
    if (types) filter.push(`search.in(document_type, '${z.array(z.enum(KNOWLEDGE_DOCUMENT_TYPES)).min(1).parse(types).join(',')}', ',')`);
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error', cache: 'no-store', signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ search: query, top: limit, select, filter: filter.join(' and '),
        vectorFilterMode: 'preFilter', vectorQueries: [{ kind: 'vector', vector: embedding, k: 50, fields: 'embedding' }] }),
    });
    if (response.status === 401 || response.status === 403) throw new IndexFailure('auth');
    if (response.status !== 200) throw new IndexFailure('http');
    try {
      return parseHits(await response.json(), limit, types);
    } catch {
      throw new IndexFailure('bad_response');
    }
  }
  try {
    return await Promise.race([timeout, request()]);
  } catch (error) {
    throw error instanceof IndexFailure ? error : new IndexFailure('transport');
  } finally {
    clearTimeout(timer);
  }
}
