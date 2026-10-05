/** Locate a printed section heading, not a lower-case cross-reference. */
export function requestedLegalSectionStart(content: string, query: string): number | null {
  const section = query.match(/(?:\bsection\s+|§\s*)(\d{1,3})\b/i)?.[1];
  if (!section) return null;
  const terms = query.toLowerCase().match(/[a-z]{4,}/g) ?? [];
  const candidates = [...content.matchAll(/\b(\d{1,3})\.?\s+(?:\(\d+\)\s+)?[A-Z][a-z]/g)]
    .filter(match => match[1] === section
      && !/(?:section|subsection|condition|part|item|ss?\.)\s*$/i.test(content.slice(Math.max(0, match.index! - 15), match.index))
      // A contents entry or amendment schedule is not the section's operative
      // text. Require a nearby provision rather than boosting every numeral.
      && /\b(?:is|are|must|shall|may|means|applies|has|have)\b/.test(content.slice(match.index!, match.index! + 180)))
    .map(match => ({ at: match.index!, score: terms.filter(term =>
      content.slice(match.index!, match.index! + 180).toLowerCase().includes(term.replace(/s$/, ''))).length }));
  return candidates.sort((a, b) => b.score - a.score)[0]?.at ?? null;
}

/** Select a complete, contiguous legal list without increasing the allowance.
 * Opening filler yields to the list. No paraphrase or missing item is invented.
 * A list that cannot fit is explicitly marked partial, never silently complete. */
export function selectEnumeratedPassage(content: string, query: string, start: number, end: number, limit: number): string | null {
  const markers = [...content.matchAll(/\(([a-z]|\d{1,2})\)\s+/g)].filter(m =>
    m.index === 0 || /\s/.test(content[m.index! - 1]));
  for (let i = 0; i < markers.length; i += 1) {
    const first = markers[i];
    if (first[1] !== 'a' && first[1] !== '1') continue;
    const letter = first[1] === 'a';
    let last = i;
    while (last + 1 < markers.length) {
      const a = markers[last], b = markers[last + 1];
      const consecutive = letter ? b[1].length === 1 && b[1].charCodeAt(0) === a[1].charCodeAt(0) + 1
        : /^\d+$/.test(b[1]) && Number(b[1]) === Number(a[1]) + 1;
      // Roman subitems within an alphabetic item do not end the outer list.
      if (!consecutive && letter && /^[ivx]+$/.test(b[1])) {
        markers.splice(last + 1, 1);
        continue;
      }
      if (!consecutive || b.index! - a.index! > 1800) break;
      last += 1;
    }
    if (last - i < 2) continue;
    const final = markers[last];
    const tailStart = final.index! + final[0].length;
    const nextMarker = markers[last + 1]?.index ?? content.length;
    const ending = content.slice(tailStart, nextMarker).match(/[.!?](?=\s|$)|\n\s*\n/);
    const listEnd = ending ? tailStart + ending.index! + ending[0].length : nextMarker;
    const listRequested = /\b(?:all|list|objects?|objectives?|purposes?|principles|enumerate)\b/i.test(query);
    const relevant = first.index! <= end + (listRequested ? 300 : 0) && listEnd >= start;
    if (!relevant) continue;
    // Section heading and lead-in stay with the items where space permits.
    const lineStart = content.lastIndexOf('\n', first.index! - 2) + 1;
    const introStart = Math.max(0, content.lastIndexOf('\n', Math.max(0, lineStart - 2)) + 1);
    const list = content.slice(first.index!, listEnd).trim();
    if (list.length <= limit) {
      const introduction = content.slice(introStart, first.index!).trim();
      return introduction.length && introduction.length + 1 + list.length <= limit ? `${introduction}\n${list}` : list;
    }
    // This is a limitation of delivered evidence, not a claim about the Act.
    const marker = '\n[Incomplete source list: remaining items omitted.]';
    const allowance = limit - marker.length;
    if (allowance < 8) return null;
    const completeItemEnd = markers.slice(i + 1, last + 1).map(m => m.index!)
      .filter(at => at - first.index! <= allowance).at(-1);
    const excerpt = content.slice(first.index!, completeItemEnd ?? first.index! + allowance).trimEnd();
    return `${excerpt}${marker}`;
  }
  return null;
}
