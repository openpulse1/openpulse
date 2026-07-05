/**
 * Phase A geographic tagging: province detection.
 *
 * Pure, dependency-free gazetteer matcher. Given article text (title + content),
 * it returns the deduplicated snake_case province codes whose name aliases appear
 * in the text. Matching is word-boundary and case-insensitive to keep false
 * positives down. The function never throws — it returns [] on any error.
 *
 * Phase B (municipality tagging) is a separate task and is intentionally not
 * handled here.
 */

// Province code (snake_case) -> aliases to look for in article text.
const PROVINCE_ALIASES: Record<string, string[]> = {
  eastern_cape: ['Eastern Cape', 'EC Province'],
  free_state: ['Free State', 'Mangaung', 'Bloemfontein'],
  gauteng: ['Gauteng', 'Joburg', 'Johannesburg', 'Pretoria', 'Ekurhuleni', 'Tshwane'],
  kwazulu_natal: ['KwaZulu-Natal', 'KwaZulu Natal', 'KZN', 'Durban', 'eThekwini'],
  limpopo: ['Limpopo', 'Polokwane'],
  mpumalanga: ['Mpumalanga', 'Nelspruit', 'Mbombela'],
  northern_cape: ['Northern Cape', 'Kimberley'],
  north_west: ['North West', 'Mahikeng', 'Rustenburg'],
  western_cape: ['Western Cape', 'Cape Town', 'Stellenbosch', 'George'],
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Precompute one word-boundary matcher per (code, alias) pair, sorted by alias
// length descending so longer, more-specific aliases are evaluated first.
const MATCHERS: Array<{ code: string; pattern: RegExp }> = Object.entries(PROVINCE_ALIASES)
  .flatMap(([code, aliases]) => aliases.map((alias) => ({ code, alias })))
  .sort((a, b) => b.alias.length - a.alias.length)
  .map(({ code, alias }) => ({ code, pattern: new RegExp(`\\b${escapeRegExp(alias)}\\b`, 'i') }));

/**
 * Detect South African provinces mentioned in the given text.
 *
 * @param text article title + content concatenated
 * @returns deduplicated snake_case province codes (e.g. ['eastern_cape'])
 */
export function tagProvinces(text: string): string[] {
  try {
    if (!text || typeof text !== 'string') return [];

    const matched = new Set<string>();
    for (const { code, pattern } of MATCHERS) {
      if (pattern.test(text)) matched.add(code);
    }
    return [...matched];
  } catch {
    return [];
  }
}
