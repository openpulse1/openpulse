import { describe, it, expect } from 'vitest';
import {
  cleanFeedText, MAX_FEED_TEXT_CHARS, MAX_FEED_TEXT_INPUT_CHARS,
} from '@/lib/ingestion/feed-text';

// ---------------------------------------------------------------------------
// Bounded-size CORRECTNESS.
//
// This file used to assert wall-clock ratios, and that was wrong: a timing
// ratio measured under concurrent load is not a property of the code. It
// failed at 3.60x against a 3.5x threshold while the same file passed when run
// alone — a test that reports the machine's load, not the implementation.
//
// Timing now lives in __tests__/feed-text.bench.ts, which is outside normal
// test discovery and is invoked explicitly:
//
//   npx vitest bench __tests__/feed-text.bench.ts --no-file-parallelism
//
// What remains here is deterministic: every case asserts the ACTUAL output at
// the size under test. Completing without throwing is not an assertion.
// ---------------------------------------------------------------------------

const ITEM = 'Council approved the item.';

/** Wholly encoded markup with `count` explicitly closed sibling elements. */
function siblings(count: number): string {
  return `&lt;p&gt;${ITEM}&lt;/p&gt;`.repeat(count);
}

/** Wholly encoded markup nested `depth` levels deep. */
function nested(depth: number): string {
  return '&lt;div&gt;'.repeat(depth) + 'Deep text.' + '&lt;/div&gt;'.repeat(depth);
}

/** The full text `siblings(count)` would produce if no cap applied. */
function expectedSiblingText(count: number): string {
  return Array.from({ length: count }, () => ITEM).join(' ');
}

describe('repeated sibling elements produce exactly the expected text', () => {
  it.each([1, 3, 10, 100])('n=%i is reproduced in full', (count) => {
    const expected = expectedSiblingText(count);
    expect(expected.length).toBeLessThanOrEqual(MAX_FEED_TEXT_CHARS);
    expect(cleanFeedText(siblings(count))).toBe(expected);
  });

  it('no element is dropped and none is duplicated', () => {
    const text = cleanFeedText(siblings(100));
    expect(text.split(ITEM).length - 1).toBe(100);
    expect(text).not.toContain(`${ITEM}${ITEM}`);   // separator never lost
    expect(text).not.toMatch(/\s{2}/);              // and never doubled
  });
});

describe('deep nesting produces exactly the expected text', () => {
  it.each([1, 5, 50, 200])('depth=%i yields the innermost text', (depth) => {
    expect(cleanFeedText(nested(depth))).toBe('Deep text.');
  });

  it('a single unclosed level anywhere preserves the literal markup', () => {
    expect(cleanFeedText(`${'&lt;div&gt;'.repeat(3)}Deep.${'&lt;/div&gt;'.repeat(2)}`))
      .toBe('<div><div><div>Deep.</div></div>');
    expect(cleanFeedText(`${'&lt;div&gt;'.repeat(20)}Deep.${'&lt;/div&gt;'.repeat(19)}`))
      .toContain('<div>');
  });
});

describe('size bounds hold, and the retained text is exactly a prefix', () => {
  it('a field over the stored cap is cut to the cap at a word boundary', () => {
    const count = 2_000;
    const text = cleanFeedText(siblings(count));
    const full = expectedSiblingText(count);

    expect(full.length).toBeGreaterThan(MAX_FEED_TEXT_CHARS);
    expect(text.length).toBeLessThanOrEqual(MAX_FEED_TEXT_CHARS);
    // Not merely "short enough": what is kept is the exact leading text.
    expect(full.startsWith(text)).toBe(true);
    expect(text.endsWith(' ')).toBe(false);
    expect(text.startsWith(`${ITEM} ${ITEM}`)).toBe(true);
  });

  it('a field over the parser INPUT bound is cut mid-markup, so it is preserved literally', () => {
    // The input bound cuts at 200_000 chars, which lands inside an escaped
    // tag. That leaves the field malformed, condition 4 refuses it, and the
    // conservative path keeps the text literally — tags visible as text. This
    // is the documented "ambiguity preserves text" rule reaching its own
    // truncation, and it is asserted rather than assumed.
    const count = 20_000;
    const input = siblings(count);
    expect(input.length).toBeGreaterThan(MAX_FEED_TEXT_INPUT_CHARS);

    const text = cleanFeedText(input);
    const literal = `<p>${ITEM}</p>`.repeat(count);

    expect(text.length).toBeLessThanOrEqual(MAX_FEED_TEXT_CHARS);
    expect(literal.startsWith(text)).toBe(true);      // exactly the leading text
    expect(text.startsWith(`<p>${ITEM}</p><p>`)).toBe(true);
    expect(text.endsWith(' ')).toBe(false);           // word-boundary trimmed
  });

  it('the literal fallback ends on a whole word, leaving at most a partial item', () => {
    const text = cleanFeedText(siblings(20_000));
    const block = `<p>${ITEM}</p>`;

    expect(text.split(ITEM).length - 1).toBeGreaterThan(0);
    // The cap trims to a word boundary, not to an item boundary, so exactly
    // one partial block may remain — and it must be a PREFIX of a real block,
    // never a torn word or a mangled tag.
    const residue = text.replaceAll(block, '');
    expect(block.startsWith(residue)).toBe(true);
    expect(text).not.toMatch(/&lt;|&gt;/);            // entities resolved, not doubled
  });
});
