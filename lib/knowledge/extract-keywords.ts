import { callDeepSeek } from '@/lib/ai/deepseek';

const KEYWORD_SYSTEM_PROMPT =
  'Extract 3-6 search keywords from this question. Return only the keywords as a space-separated string. Focus on proper nouns, party names, politician names, policy topics. No explanation.';

/**
 * Reduce a question to a lowercase, punctuation-free keyword string.
 * Used as the graceful-degradation fallback when extraction fails.
 */
function simplifyQuestion(question: string): string {
  return question
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extract search keywords for the FTS leg of match_knowledge_chunks().
 *
 * The hybrid retrieval function expects pre-extracted keywords in
 * query_keywords — raw natural-language questions return zero FTS hits by
 * design. On any failure this degrades gracefully to a simplified version of
 * the question rather than throwing, so retrieval always has something to run.
 */
export async function extractKeywords(question: string): Promise<string> {
  const trimmed = question.trim();
  if (!trimmed) return '';

  try {
    const { text: raw } = await callDeepSeek(KEYWORD_SYSTEM_PROMPT, trimmed, 'keywords');
    const keywords = raw
      .replace(/[\r\n]+/g, ' ')
      .replace(/["'`]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    return keywords || simplifyQuestion(trimmed);
  } catch (err) {
    console.error('[extract-keywords] extraction failed, using simplified question', {
      message: err instanceof Error ? err.message : String(err),
    });
    return simplifyQuestion(trimmed);
  }
}
