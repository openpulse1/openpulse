import type { SupabaseClient } from '@supabase/supabase-js';

export const MAX_MEMORY_KEY_CHARS = 64;
export const MAX_MEMORY_VALUE_CHARS = 500;
export const MAX_MEMORIES_PER_RESPONSE = 3;
const MAX_MEMORY_SCAN_CHARS = 20_000;
const MAX_MEMORY_TAGS_SCANNED = 25;

export type ClientMemoryCandidate = {
  key: string;
  value: string;
};

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

function normalizeWhitespace(value: string): string {
  return value.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

function normalizeMemoryKey(value: string): string {
  return normalizeWhitespace(value).toLocaleLowerCase('en-ZA');
}

function normalizeForGrounding(value: string): string {
  return normalizeWhitespace(value).toLocaleLowerCase('en-ZA');
}

/**
 * Extracts bounded memory tags from a response, but accepts a value only when
 * the current user message contains that value. This keeps retrieved content,
 * session history and generated text from manufacturing persistent client
 * facts on their own.
 */
export function extractGroundedMemories(
  responseText: string,
  currentUserMessage: string
): ClientMemoryCandidate[] {
  const groundedIn = normalizeForGrounding(currentUserMessage);
  if (!groundedIn) return [];

  const scanText = responseText.slice(0, MAX_MEMORY_SCAN_CHARS);
  const pattern = /\[REMEMBER:([^=\]\r\n]{1,256})=([^\]\r\n]{1,2000})\]/gi;
  const byKey = new Map<string, ClientMemoryCandidate>();
  let scanned = 0;

  for (let match = pattern.exec(scanText); match !== null; match = pattern.exec(scanText)) {
    scanned += 1;
    if (scanned > MAX_MEMORY_TAGS_SCANNED) break;

    const rawKey = match[1];
    const rawValue = match[2];
    if (hasControlCharacter(rawKey) || hasControlCharacter(rawValue)) {
      continue;
    }

    const key = normalizeMemoryKey(rawKey);
    const value = normalizeWhitespace(rawValue);
    if (
      key.length < 1 ||
      key.length > MAX_MEMORY_KEY_CHARS ||
      value.length < 1 ||
      value.length > MAX_MEMORY_VALUE_CHARS ||
      !groundedIn.includes(normalizeForGrounding(value))
    ) {
      continue;
    }

    if (byKey.has(key)) {
      byKey.set(key, { key, value });
      continue;
    }

    if (byKey.size < MAX_MEMORIES_PER_RESPONSE) {
      byKey.set(key, { key, value });
    }
  }

  return [...byKey.values()];
}

export async function persistGroundedMemories(
  db: SupabaseClient,
  clientId: string,
  responseText: string,
  currentUserMessage: string
): Promise<void> {
  const memories = extractGroundedMemories(responseText, currentUserMessage);
  if (memories.length === 0) return;

  const { error } = await db.rpc('upsert_bounded_client_memories', {
    p_client_id: clientId,
    p_memories: memories,
  });

  if (error) throw error;
}
