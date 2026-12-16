/**
 * The document classes knowledge_chunks may hold. This mirrors the production
 * CHECK constraint knowledge_chunks_document_type_check exactly; it is the
 * vocabulary both ingestion and retrieval filtering are validated against, so
 * the two cannot drift apart.
 */
export const KNOWLEDGE_DOCUMENT_TYPES = [
  'article',
  'white_paper',
  'report',
  'speech',
  'press_release',
  'manifesto',
  'ruling',
  'parliamentary_record',
  'budget',
  'policy_document',
  'research_document',
  'legislation',
  'municipal_notice',
  'hearing_transcript',
] as const;

export type KnowledgeDocumentType = (typeof KNOWLEDGE_DOCUMENT_TYPES)[number];

const KNOWN = new Set<string>(KNOWLEDGE_DOCUMENT_TYPES);

export function isKnowledgeDocumentType(value: unknown): value is KnowledgeDocumentType {
  return typeof value === 'string' && KNOWN.has(value);
}
