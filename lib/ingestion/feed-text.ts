import { load as loadHtml, type CheerioAPI } from 'cheerio';

// ---------------------------------------------------------------------------
// Feed text selection and cleaning.
//
// The previous mapper read `item.contentSnippet ?? item.content`. In
// rss-parser both of those come from the SAME source — for RSS 2.0 that source
// is always <description>, never <content:encoded> — so a publisher who ships
// the full body in <content:encoded> had it discarded, and a publisher who
// double-escapes its markup had that markup stored as if it were prose.
//
// Two separate jobs live here:
//   1. WHICH field to read, by a fixed preference order (never by length, and
//      never by concatenating two fields that describe the same article);
//   2. HOW to turn that field into text, using the HTML parser the repository
//      already depends on rather than pattern-matching tags out of a string.
//
// The governing rule for every decision below is that ambiguity preserves
// text. Reporting that is kept when it should have been trimmed costs a reader
// a line of furniture; reporting that is deleted is gone, and nothing
// downstream can tell that it ever existed.
// ---------------------------------------------------------------------------

/** Largest markup blob handed to the parser. A feed is capped at RSS_MAX_BYTES
 *  overall, but one item inside it can still be pathological; parsing is the
 *  expensive step and the run has a deadline to keep. */
export const MAX_FEED_TEXT_INPUT_CHARS = 200_000;

/** Largest cleaned text stored for one article. Stored text is a bounded
 *  extract of what the feed published — never a guarantee of the full article.
 *  See `boundLength` for the exact truncation rule. */
export const MAX_FEED_TEXT_CHARS = 20_000;

/** Layers of entity escaping unwrapped before parsing. eNCA publishes
 *  `&amp;lt;span&amp;gt;`, which is markup escaped twice: one decode still
 *  leaves `&lt;span&gt;`, and a parser handed that sees no tags at all. */
const MAX_UNESCAPE_PASSES = 3;

/**
 * Element names accepted as evidence that an escaped string is really markup.
 *
 * Deliberately a closed list of HTML elements. `&lt;ANC&gt;` on a placard is
 * escaped PROSE and must survive as the literal text `<ANC>`; unescaping it
 * turns it into an unknown element and the parser then drops it. Only names
 * that are actually HTML can justify treating a string as encoded markup.
 */
const HTML_TAG_NAMES = new Set([
  'a', 'abbr', 'address', 'article', 'aside', 'b', 'blockquote', 'br', 'caption',
  'cite', 'code', 'col', 'colgroup', 'dd', 'div', 'dl', 'dt', 'em', 'embed',
  'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header',
  'hr', 'i', 'iframe', 'img', 'ins', 'li', 'main', 'mark', 'nav', 'object', 'ol',
  'p', 'picture', 'pre', 'q', 's', 'script', 'section', 'small', 'source', 'span',
  'strong', 'style', 'sub', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead',
  'time', 'tr', 'u', 'ul', 'video',
]);

/** Elements whose CONTENT is never reporting. Removed as elements, so their
 *  text never reaches the output — this is also why no script or stylesheet
 *  body can be mistaken for prose. Cheerio parses; it does not execute
 *  scripts, resolve `src`, or load anything over the network. */
const DROP_SELECTOR = 'script,style,noscript,template,iframe,object,embed,svg,form,button,select,textarea';

/** Elements that end a line of text. A separator is placed on BOTH sides:
 *  `Cape<p>Town</p>` fuses into one word if only the trailing side is marked. */
const BLOCK_SELECTOR = [
  'p', 'div', 'section', 'article', 'header', 'footer', 'aside', 'main',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'table', 'thead', 'tbody', 'tr', 'td', 'th', 'blockquote', 'figure',
  'figcaption', 'pre', 'hr', 'address', 'br',
].join(',');

/**
 * The WordPress trailer, as a whole final sentence:
 *   "The post <TITLE> appeared first on <PUBLICATION>."
 *
 * Matching the shape is NOT sufficient evidence to delete it — "The post about
 * corruption appeared first on the council website." is reporting with the
 * same shape. The title span must also equal the article's own title, which is
 * what makes the sentence furniture rather than a sentence. Without a title to
 * compare against, nothing is removed.
 */
const TRAILER_MARKER = ' appeared first on ';
const TRAILER_LEAD = 'the post ';
const MAX_TRAILER_TITLE = 200;
/** Publication span: one bounded sentence ending in a full stop. The two
 *  character classes are disjoint, so this cannot backtrack. */
const TRAILER_PUBLICATION = /^[^.!?…]{1,80}[.…]$/;
const SENTENCE_END_BEFORE = /[.!?…]\s$/;

/**
 * Locates the trailer by scanning, not by a backtracking pattern.
 * Returns the cut point and the title it claims, or null when the shape does
 * not hold. Finding the shape is necessary but NOT sufficient to remove it —
 * see `stripTrailingFurniture`.
 */
function findWordPressTrailer(text: string): { index: number; title: string } | null {
  const markerAt = text.toLowerCase().lastIndexOf(TRAILER_MARKER);
  if (markerAt === -1) return null;

  const publication = text.slice(markerAt + TRAILER_MARKER.length);
  if (!TRAILER_PUBLICATION.test(publication)) return null;

  const prefix = text.slice(0, markerAt);
  const leadAt = prefix.toLowerCase().lastIndexOf(TRAILER_LEAD);
  if (leadAt === -1) return null;

  const title = prefix.slice(leadAt + TRAILER_LEAD.length);
  if (title.length === 0 || title.length > MAX_TRAILER_TITLE) return null;
  if (/[.!?…]/.test(title)) return null;

  // The trailer must be a whole sentence, not the tail of one.
  if (leadAt > 0 && !SENTENCE_END_BEFORE.test(text.slice(Math.max(0, leadAt - 2), leadAt))) {
    return null;
  }
  return { index: leadAt, title };
}

/** Folds case, quote style and punctuation so a title comparison is not lost
 *  to a curly apostrophe. Used ONLY for comparison, never on stored text. */
function foldForComparison(value: string): string {
  return value
    .toLowerCase()
    .replace(/[‘’‛]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** True when the string carries at least one escaped CLOSING HTML tag.
 *
 *  Necessary evidence that a field MIGHT be encoded markup, but never
 *  sufficient on its own: a field can quote `&lt;/p&gt;` inside prose that is
 *  already wrapped in real HTML. `unescapeMarkupLayers` decides using
 *  structure; this only says there is something to consider decoding. */
function hasEncodedMarkup(value: string): boolean {
  const closing = /&(?:amp;)*lt;\/\s*([a-z][a-z0-9]{0,9})\s*&(?:amp;)*gt;/gi;
  for (const match of value.matchAll(closing)) {
    if (HTML_TAG_NAMES.has(match[1]!.toLowerCase())) return true;
  }
  return false;
}

/**
 * Decodes exactly one layer of HTML entities without touching real tags.
 *
 * `<textarea>` content is RCDATA: the parser resolves entities inside it but
 * does not treat `<span>` as an element. So an escaped `&lt;span&gt;` comes
 * back as text `<span>`, while an already-unescaped `<span>` is returned
 * unchanged — which is what lets the caller unwrap escaping layer by layer.
 */
function decodeEntityLayer(value: string): string {
  // A literal closing tag would end the RCDATA region early and truncate the
  // input. Leave such a string for the ordinary parse instead of mangling it.
  if (/<\/textarea/i.test(value)) return value;
  const $ = loadHtml(`<textarea>${value}</textarea>`);
  return $('textarea').text();
}

/** Parses a fragment. No wrapper of ours exists, so no source tag can close
 *  one and orphan the remainder of the item.
 *
 *  Source locations are requested so the decoding decision can be made on
 *  where tags REALLY were in the source, rather than on the shape of the tree
 *  the parser repaired them into. */
function parseFragment(markup: string): CheerioAPI {
  return loadHtml(markup, { sourceCodeLocationInfo: true }, false);
}

/** Whether the parse produced real element structure, as opposed to a single
 *  run of text that merely looks like markup. */
function hasElements($: CheerioAPI): boolean {
  return $.root().find('*').length > 0;
}

/**
 * Whether a parsed field is markup all the way through, rather than prose with
 * tags quoted inside it.
 *
 * The test is text sitting at the TOP LEVEL, outside every element. A body
 * published as markup puts its words inside elements, so the only stray text
 * is the whitespace between them. A sentence that quotes tags leaves its own
 * words stranded at the top level, and that is the signal.
 */
function isWhollyMarkup($: CheerioAPI): boolean {
  const strayText = $.root().contents().toArray()
    .filter((node) => (node as { type?: string }).type === 'text')
    .map((node) => (node as { data?: string }).data ?? '')
    .join('');
  return strayText.trim() === '';
}

/**
 * Standard HTML void elements. They have no closing tag in any well-formed
 * source, so their absence is not evidence of a parser repair.
 */
const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

/**
 * Whether the ORIGINAL encoded structure justifies the decode, as opposed to
 * the repaired tree merely looking tidy.
 *
 * A parser repairs malformed input by inventing the closing tags it needs, and
 * an unclosed element swallows everything after it. `<ANC> announced a plan`
 * therefore parses to a single element with no stray text at the top level —
 * indistinguishable, by the shape of the repaired tree alone, from a body that
 * was genuinely published as markup. The prose has simply moved inside an
 * element that never existed in the source.
 *
 * The evidence is taken from the parser's own source-location record, which
 * says where each tag actually appeared in the string it parsed:
 *
 *   - a supported element name, checked for EVERY element including empty
 *     ones — an empty `<ANC></ANC>` beside real markup is still a quotation,
 *     and skipping it let the whole field be decoded;
 *   - an explicit start tag in the source, so an element the parser inserted
 *     on its own (no location at all) is never taken as the publisher's;
 *   - an explicit end tag in the source, except for void elements, which
 *     never have one.
 *
 * One traversal, constant work per element: no rescan of the field per
 * element, and no subtree text extraction.
 */
interface TagLocation { startTag?: unknown; endTag?: unknown }

function hasOriginalStructuralEvidence($: CheerioAPI): boolean {
  let sufficient = true;
  $.root().find('*').each((_, element) => {
    if (!sufficient) return;
    const name = ((element as { tagName?: string }).tagName ?? '').toLowerCase();
    if (!HTML_TAG_NAMES.has(name)) { sufficient = false; return; }

    const location = (element as { sourceCodeLocation?: TagLocation }).sourceCodeLocation;
    // No location means the parser inserted this element itself.
    if (!location?.startTag) { sufficient = false; return; }
    if (VOID_ELEMENTS.has(name)) return;
    if (!location.endTag) { sufficient = false; }
  });
  return sufficient;
}

/**
 * Whole-field decoding policy.
 *
 * Decoding rewrites a field's meaning, so it is done only when the field is
 * markup in its entirety. Three conditions must all hold, and each one exists
 * because a weaker version of it lost reporting:
 *
 *   1. The field must not already parse into elements. A field that does is
 *      HTML, and whatever escaping it still contains is prose its author
 *      quoted — a placard, a tag named in an example, a script quoted in a
 *      story about defacement.
 *
 *   2. There must be an escaped closing tag with a known HTML name. Necessary,
 *      never sufficient.
 *
 *   3. The decoded form must be WHOLLY markup: no prose left at the top level,
 *      outside the elements. This is the condition that separates a body
 *      published as encoded markup from a sentence quoting a tag pair. Without
 *      it, "The defacement injected &lt;script&gt;…&lt;/script&gt; into the
 *      page." decodes into a real script element, that element is stripped as
 *      untrusted, and the sentence loses its subject — prose silently promoted
 *      into executable markup.
 *
 *   4. EVERY element, empty ones included, must be justified by the original
 *      source: a supported HTML name, an explicit start tag, and an explicit
 *      end tag unless it is a void element. Condition 3 reads the repaired
 *      tree, and a leading unclosed tag repairs into a tree with no stray text
 *      at all — "&lt;ANC&gt; announced a plan" looks wholly structural once
 *      the parser has wrapped the sentence in an element the source never
 *      closed. Judging only text-bearing elements was not enough either:
 *      "&lt;ANC&gt;&lt;/ANC&gt;&lt;b&gt;vote&lt;/b&gt;" hid its quotation in
 *      an EMPTY unknown element and the whole field was decoded.
 *
 * When a decode produces no elements yet, it is accepted only if another
 * encoded layer remains beneath it; that is what carries doubly-encoded feeds
 * through to the layer where condition 3 can be judged.
 *
 * UNAVOIDABLE AMBIGUITY: a field consisting solely of a quoted tag pair and
 * nothing else — `&lt;b&gt;vote&lt;/b&gt;` with no surrounding sentence — is
 * indistinguishable from a one-element body published as encoded markup. Both
 * are wholly markup once decoded. Such a field is decoded, and the quotation
 * is lost. Adding surrounding prose, which any real sentence has, resolves it.
 */
function unescapeMarkupLayers(value: string): { markup: string; parsed: CheerioAPI } {
  let markup = value;
  let parsed = parseFragment(markup);

  for (let pass = 0; pass < MAX_UNESCAPE_PASSES; pass += 1) {
    if (hasElements(parsed)) break;              // condition 1
    if (!hasEncodedMarkup(markup)) break;        // condition 2

    const decoded = decodeEntityLayer(markup);
    if (decoded === markup) break;
    const next = parseFragment(decoded);

    if (hasElements(next)) {
      // condition 3 — the last layer, judged on what it actually produced.
      if (!isWhollyMarkup(next)) break;
      // condition 4 — and judged again against the string it came from, so a
      // parser repair cannot pass itself off as the publisher's structure.
      if (!hasOriginalStructuralEvidence(next)) break;
      markup = decoded;
      parsed = next;
      break;
    }

    // No structure yet. Continue only while another encoded layer remains;
    // a decode that yields neither structure nor a further layer was prose.
    if (!hasEncodedMarkup(decoded)) break;
    markup = decoded;
    parsed = next;
  }
  return { markup, parsed };
}

/** Collapses whitespace only. Letters, marks, digits, punctuation and every
 *  non-ASCII character are left exactly as the publisher wrote them, so names,
 *  currency amounts and quotation marks survive unchanged. */
function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * Removes the WordPress trailer only when the article's own title proves it is
 * furniture. Returns the text unchanged whenever the evidence is short of
 * that: no title supplied, title does not match, or no trailer present.
 */
function stripTrailingFurniture(text: string, title: string | null | undefined): string {
  if (!title) return text;
  const found = findWordPressTrailer(text);
  if (!found) return text;
  const articleTitle = foldForComparison(title);
  if (!articleTitle || foldForComparison(found.title) !== articleTitle) return text;
  return text.slice(0, found.index).trim();
}

/**
 * Trims to the cap. Exact behaviour, which does not widen the cap:
 *
 *   - at or under the cap            → returned unchanged;
 *   - a space in the last 10% of the
 *     cut                            → cut there, so no word is split;
 *   - no such space (a single token
 *     longer than the cap, or one
 *     whose last space is early)     → cut at exactly `maxChars`.
 *
 * The last case splits a token, because the alternative is discarding text
 * back to a distant boundary. The result is never longer than `maxChars`.
 */
function boundLength(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > maxChars * 0.9 ? cut.slice(0, lastSpace) : cut).trim();
}

export interface CleanFeedTextOptions {
  maxChars?: number;
  /** The article's own title. Supplying it is what allows a publisher trailer
   *  to be recognised as furniture; without it, nothing is removed. */
  title?: string | null;
}

/**
 * Turns one feed field into readable text.
 *
 * Returns '' when the field holds no reporting — markup only, whitespace only,
 * an empty string, or a non-string. Callers use that emptiness to decide
 * whether to fall back to another field, so it must be honest: a field that
 * cleans to nothing is indistinguishable from a field that was never there.
 */
export function cleanFeedText(raw: unknown, options: CleanFeedTextOptions = {}): string {
  const { maxChars = MAX_FEED_TEXT_CHARS, title = null } = options;
  if (typeof raw !== 'string') return '';
  const bounded = raw.length > MAX_FEED_TEXT_INPUT_CHARS
    ? raw.slice(0, MAX_FEED_TEXT_INPUT_CHARS)
    : raw;
  if (bounded.trim() === '') return '';

  let text: string;
  try {
    // The parse used to choose the decoding is reused, so a field is parsed
    // once per layer considered rather than twice.
    const { parsed: $ } = unescapeMarkupLayers(bounded);
    const root = $.root();
    root.find(DROP_SELECTOR).remove();
    root.find(BLOCK_SELECTOR).each((_, element) => {
      $(element).before('\n').after('\n');
    });
    text = root.text();
  } catch {
    // A parser that cannot make sense of the input yields no text rather than
    // a half-parsed fragment. The caller then falls back to another field.
    return '';
  }

  return boundLength(stripTrailingFurniture(collapseWhitespace(text), title), maxChars);
}

/** Fields read from a parsed feed item, in preference order. */
export type FeedTextField = 'content:encoded' | 'content' | 'summary';

/**
 * Preference order, and why it is this order:
 *
 *   content:encoded — RSS 2.0's full-body element. rss-parser keeps it under
 *                     its own key and never folds it into `item.content`, so
 *                     nothing else can supply it.
 *   content         — Atom <content> (the body) and RSS <description> (usually
 *                     a teaser) both land here. Preferring content:encoded
 *                     first is what separates the two cases.
 *   summary         — Atom <summary>. Last, because a feed carrying both has
 *                     put the article in <content>.
 *
 * Order is fixed. Length is never the tie-breaker: a long field can be
 * navigation furniture and a short one can be the whole story, and choosing by
 * size makes the stored text unpredictable per publisher.
 */
const FIELD_ORDER: readonly FeedTextField[] = ['content:encoded', 'content', 'summary'];

export interface FeedTextSelection {
  /** Cleaned text, or null when no field yielded any. */
  text: string | null;
  /** Which field it came from; null when none did. */
  field: FeedTextField | null;
  /** A more-preferred field was present but yielded no text. */
  fellBack: boolean;
}

/**
 * Chooses the field to store from one parsed feed item.
 *
 * Exactly one field is stored. Fields are not concatenated: a feed that
 * publishes both a summary and a body would otherwise store the first
 * paragraph twice, which reads to a model as corroboration rather than
 * repetition.
 */
export function selectFeedText(
  item: Record<string, unknown>,
  options: CleanFeedTextOptions = {},
): FeedTextSelection {
  const title = options.title ?? (typeof item.title === 'string' ? item.title : null);
  let fellBack = false;
  for (const field of FIELD_ORDER) {
    const raw = item[field];
    if (raw === undefined || raw === null) continue;
    const text = cleanFeedText(raw, { ...options, title });
    if (text) return { text, field, fellBack };
    // Present but empty once cleaned: markup-only, whitespace-only, or a shape
    // this cleaner cannot read. Fall through, and say that we did.
    fellBack = true;
  }
  return { text: null, field: null, fellBack };
}
