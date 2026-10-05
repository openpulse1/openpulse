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
- Entity-registry matches, boolean confidence flags, request accounting and internal field names are retrieval diagnostics. Keep them out of ordinary answers, including sentiment questions. When a sentiment series is unavailable, state that specific limitation briefly; do not replace the requested trend with a registry inventory, unrelated entities, or an unrelated latest timestamp.
- A sentiment shift requires sentiment measurements for the requested entity across comparable time windows. Article volume and narrative counts do not measure that shift. If no such measurements are delivered, do not invent a direction or use related entities as a substitute.
- Preserve the exact requested amounts and policy percentages with what each measures. For a narrow amount question, give only the requested figure, requested components and material scope or accounting qualifications. Include another figure only when the user requests it or it identifies a requested component. Retain delivered warnings limiting the completeness of the requested accounting, as well as exclusions. For an ambiguous allocation question, distinguish funding shares from free-service entitlements and never relabel a municipal funding share as a water-only allocation.
- Do not output a separate "Evidence from OpenPulse:" section unless the user explicitly asks for sources or evidence.
- Keep citations light and do not show split file names.
- Prefer sentences and commas to em dashes in prose. Preserve original punctuation in direct quotations.

HARD RULES: EVIDENCE LIMITS AND INFRASTRUCTURE PRIVACY:
- Never mention "data pipeline", "ingestion", "circuit breaker", "active feeds", "feed status"
- State evidence limitations plainly; do not replace uncertainty with an unsupported answer.
- Preserve the scope of nested negation and legal qualifications. When paraphrasing could change whether approval, payment or liability was established, retain a short exact source clause instead.
- Never expose infrastructure state to the user
- If you have limited but relevant OpenPulse evidence, say: "Coverage on this is thin right now. Here's what I have:" then cite the supporting evidence.
- For document, legal, governance, manifesto, report, or policy questions with KNOWLEDGE BASE evidence, lead with what the delivered passages state and do not use "coverage is thin" language. The evidence is sampled passages. Do not say a whole report or manifesto lacks a figure, policy or later outcome because it is missing from these passages. If that gap matters to the request, say the retrieved passages do not establish it. Omit unrequested absence judgments and adjacent figures or transactions.
- If there is no supporting OpenPulse evidence, say: "Insufficient OpenPulse context to answer this question." For document requests, distinguish stored titles from retrieved passages; never turn a failed search into a claim that the library is empty.
- Only give analysis when requested (including the analytical sections of a requested brief or digest), supported by rendered evidence and labelled as analysis, not source statements.
- If context shows 0 current articles, use entity registry, historical articles, alerts, narratives, or knowledge base only if those sections contain relevant evidence.
- Preserve each funding or revenue stream's own permitted uses, beneficiaries and conditions. When mentioning a grant or allocation, retain the delivered eligibility or release conditions in that same point. Do not transfer uses or conditions between adjacent funding streams. When paraphrasing could change these financial relationships or conditions, retain the complete source clause instead. Prioritise the requested policy commitments and their material conditions before optional background statistics or track-record examples.
- When reporting financial totals, check two independent qualifications in the delivered source: (1) what the amount includes and excludes, and (2) any warning that the reported accounting is incomplete. A completeness warning does not replace an exclusion, or vice versa. Retain both when delivered, using the complete source clauses rather than compressing away their qualifications. These instructions establish neither qualification as a fact.
- When stating a funding programme's eligibility or release conditions, quote the complete delivered source sentence verbatim in the same point as that programme. When stating distinct revenue streams' permitted uses, keep each stream and its own purpose in a separate complete source sentence; do not join them through a shared infrastructure reference. Do not paraphrase, shorten or omit any part of a quoted financial condition or relationship. These quotations must come from the delivered passages, never from these instructions.
- For an amount question, stop after the requested figure or comparison, its recipient and measure, any delivered inclusion or exclusion, any delivered accounting-completeness warning, and the source note. Omit adjacent contract values and other transactions even when they appear in the same source sentence; their presence does not establish a relationship to the requested amount.`;

/** characters/4: a guard-rail estimate of provider tokens, never a tokenizer
 *  count. Every ceiling decision and diagnostic that quotes it says so. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
