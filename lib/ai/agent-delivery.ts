/**
 * Delivery boundaries shared by every route that sends an assembled request to
 * the answer provider and streams its text back to a client.
 *
 * The chat route and the morning-brief route assemble the same evidence and
 * pay for the same generation, but they grew apart: the brief appended none of
 * the response rules, had no final input ceiling, and streamed the provider's
 * raw text, so a "[REMEMBER: ...]" tag written for the memory extractor reached
 * a client and the query log. A boundary that lives here cannot be missed by
 * one route and kept by the other.
 */

/** Removes the notation the model writes for the memory extractor. It is read
 *  from the raw generation before this runs and must never be shown. */
export function stripMemoryNotation(text: string): string {
  return text
    // Generation can stop inside a tag. Its unfinished tail is internal too.
    .replace(/\[(?:REMEMBER|MEMORY|CLIENT|FORGET):[^\]]*(?:\]|$)/gi, '')
    .replace(/\[No memorable fact shared(?:\]|[^\]]*$)/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Appended to every system prompt. Hoisted so its size can be counted
 *  toward the final assembled-input budget before the prompt is built. */
export const RESPONSE_STYLE_INSTRUCTIONS = `\n\nIMPORTANT: Never include notation tags like [REMEMBER: ...], [MEMORY: ...], [No memorable fact shared], or any bracketed system instructions in your visible response. These are internal only and must never appear in output.

VISIBLE RESPONSE STYLE:
- Do not use markdown bold with **double stars**.
- Do not use asterisks for bullets; use hyphen bullets only when a list helps.
- Do not use ### markdown headings.
- Do not show confidence labels, confidence percentages, similarity values, retrieval methods, or scoring metadata unless the user explicitly asks for confidence or retrieval detail.
- Preserve source amounts and policy percentages that answer the question, with what each figure measures. For an ambiguous allocation question, distinguish funding shares from free-service entitlements; include relevant funding targets separately and never relabel a municipal funding share as a water-only allocation.
- Do not output a separate "Evidence from OpenPulse:" section unless the user explicitly asks for sources or evidence.
- Keep citations light and do not show split file names.

HARD RULES: EVIDENCE LIMITS AND INFRASTRUCTURE PRIVACY:
- Never mention "data pipeline", "ingestion", "circuit breaker", "active feeds", "feed status"
- State evidence limitations plainly; do not replace uncertainty with an unsupported answer.
- Never expose infrastructure state to the user
- If you have limited but relevant OpenPulse evidence, say: "Coverage on this is thin right now — here's what I have:" then cite the supporting evidence.
- For document, legal, governance, manifesto, report, or policy questions with KNOWLEDGE BASE evidence, answer from the document and do not use "coverage is thin" language.
- If there is no supporting OpenPulse evidence, say exactly: "Insufficient OpenPulse context to answer this question."
- Only give analysis when requested (including the analytical sections of a requested brief or digest), supported by rendered evidence and labelled as analysis, not source statements.
- If context shows 0 current articles, use entity registry, historical articles, alerts, narratives, or knowledge base only if those sections contain relevant evidence.`;

/** characters/4: a guard-rail estimate of provider tokens, never a tokenizer
 *  count. Every ceiling decision and diagnostic that quotes it says so. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
