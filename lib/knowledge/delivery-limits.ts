// Preserve complete leading passages without allowing unusually large rows to
// consume the request. Larger rows keep the ordinary query-aware excerpt.
export const FULL_KNOWLEDGE_CHUNK_COUNT = 2;
export const MAX_FULL_KNOWLEDGE_CHUNK_CHARS = 6_000;
