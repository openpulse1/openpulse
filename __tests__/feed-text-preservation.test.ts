import { describe, it, expect } from 'vitest';
import { cleanFeedText, MAX_FEED_TEXT_CHARS } from '@/lib/ingestion/feed-text';

// ---------------------------------------------------------------------------
// Preservation regressions. Each one is a case where the cleaner destroyed
// reporting: text is lost, not merely reformatted. Pure functions only — no
// network, no fixtures, no egress.
// ---------------------------------------------------------------------------

describe('cleaning preserves reporting', () => {
  it('R1: escaped angle brackets in prose are text, not tags', () => {
    const text = cleanFeedText('<p>The placard read &lt;ANC&gt; outside the council.</p>');
    expect(text).toBe('The placard read <ANC> outside the council.');
  });

  it('R2: a sentence that reads like WordPress furniture but is reporting survives', () => {
    const sentence = 'The post about corruption appeared first on the council website.';
    expect(cleanFeedText(`<p>${sentence}</p>`)).toBe(sentence);
  });

  it('R3: a stray closing tag does not truncate the rest of the item', () => {
    const text = cleanFeedText('<p>Briefing.</p></div><p>ANC approved R2 million.</p>');
    expect(text).toContain('Briefing.');
    expect(text).toContain('ANC approved R2 million.');
  });

  it('R4: text before a block element keeps its word boundary', () => {
    const text = cleanFeedText('Cape<p>Town approved funding.</p>');
    expect(text).toBe('Cape Town approved funding.');
    expect(text).not.toContain('CapeTown');
  });
});

describe('escaped prose is told apart from encoded markup', () => {
  // The discriminator is an escaped CLOSING html tag. Prose quoting an angle
  // bracket has no closing partner; encoded markup essentially always does.

  it('does not unescape prose that merely contains angle brackets', () => {
    expect(cleanFeedText('<p>Turnout was &lt;30% in three wards.</p>'))
      .toBe('Turnout was <30% in three wards.');
    expect(cleanFeedText('<p>The sign read &lt;VOTE&gt; in red paint.</p>'))
      .toBe('The sign read <VOTE> in red paint.');
    // An unknown NAME is not evidence, even in closing form.
    expect(cleanFeedText('<p>She wrote &lt;/ANC&gt; on the board.</p>'))
      .toBe('She wrote </ANC> on the board.');
  });

  it('still unescapes real encoded markup — the eNCA recovery is preserved', () => {
    // Singly escaped, as rss-parser hands it over after XML decoding.
    const single = '&lt;span&gt;Premier opens the clinic&lt;/span&gt;'
      + '&lt;div&gt;&lt;script src="https://cdn.example/jw.js"&gt;&lt;/script&gt;&lt;/div&gt;'
      + '&lt;p&gt;The premier said the clinic in Mpumalanga would open on Monday.&lt;/p&gt;';
    const text = cleanFeedText(single);
    expect(text).toBe('Premier opens the clinic The premier said the clinic in Mpumalanga would open on Monday.');
    expect(text).not.toContain('<span>');
    expect(text).not.toContain('cdn.example');
  });

  it('unwraps more than one layer when the evidence holds at each layer', () => {
    const double = '&amp;lt;p&amp;gt;Council approved R2 million.&amp;lt;/p&amp;gt;';
    expect(cleanFeedText(double)).toBe('Council approved R2 million.');
  });
});

describe('word-boundary truncation', () => {
  it('returns text at or under the cap unchanged', () => {
    const exact = 'a'.repeat(MAX_FEED_TEXT_CHARS);
    expect(cleanFeedText(exact)).toHaveLength(MAX_FEED_TEXT_CHARS);
    expect(cleanFeedText(exact)).toBe(exact);
  });

  it('cuts at a word boundary when one falls in the last tenth of the cut', () => {
    const text = cleanFeedText(`${'word '.repeat(MAX_FEED_TEXT_CHARS)}`);
    expect(text.length).toBeLessThanOrEqual(MAX_FEED_TEXT_CHARS);
    expect(text.endsWith('word')).toBe(true);   // no split token
    expect(text).not.toMatch(/\s$/);
  });

  it('cuts an overlong single token at exactly the cap rather than discarding it', () => {
    // No boundary exists, so there is nothing to cut back to. The documented
    // behaviour is a cut at the cap: the token is split, never dropped, and
    // the cap is not widened to accommodate it.
    const oneToken = 'x'.repeat(MAX_FEED_TEXT_CHARS + 5_000);
    const text = cleanFeedText(oneToken);
    expect(text).toHaveLength(MAX_FEED_TEXT_CHARS);
    expect(text).toBe('x'.repeat(MAX_FEED_TEXT_CHARS));
  });

  it('cuts at the cap when the last space is too early to be a useful boundary', () => {
    // One space near the start, then a very long token: cutting back to that
    // space would discard almost the whole extract, so the cap wins.
    const text = cleanFeedText(`lead ${'y'.repeat(MAX_FEED_TEXT_CHARS + 100)}`);
    expect(text).toHaveLength(MAX_FEED_TEXT_CHARS);
    expect(text.startsWith('lead y')).toBe(true);
  });

  it('a custom cap is honoured and never exceeded', () => {
    const text = cleanFeedText('<p>The council approved the budget on Tuesday.</p>', { maxChars: 20 });
    expect(text.length).toBeLessThanOrEqual(20);
  });
});

// ---------------------------------------------------------------------------
// Mixed content: escaped prose sitting beside real markup.
//
// The defect these pin down: an escaped closing tag ANYWHERE in a field was
// read as proof that the WHOLE field needed another decoding pass. That
// promoted quoted prose elsewhere in the same field into structural or
// executable elements, which were then stripped — the text vanished silently.
//
// The fix is structural, not lexical: a field that already parses into
// elements is HTML, and its escaping is prose. No rule below is specific to
// any word, publisher or sentence.
// ---------------------------------------------------------------------------

describe('mixed content is decoded in context, not whole-field', () => {
  it('M1: a quoted closing tag elsewhere does not re-decode the field', () => {
    const text = cleanFeedText(
      '<p>The placard read &lt;ANC&gt; outside the council.</p>\n'
      + '<p>The example ended with &lt;/p&gt;.</p>'
    );
    expect(text).toBe(
      'The placard read <ANC> outside the council. The example ended with </p>.'
    );
  });

  it('M2: a quoted script tag is reporting; a real script element is not', () => {
    const text = cleanFeedText(
      "<p>The defacement injected &lt;script&gt;alert('hi')&lt;/script&gt; into the page.</p>"
      + '<script>realBad()</script>'
    );
    expect(text).toBe("The defacement injected <script>alert('hi')</script> into the page.");
    expect(text).not.toContain('realBad');
  });

  it('already-valid HTML is never decoded, whatever it quotes', () => {
    expect(cleanFeedText('<p>Use &lt;strong&gt; for emphasis, the guide says.</p>'))
      .toBe('Use <strong> for emphasis, the guide says.');
    expect(cleanFeedText('<div><p>Close it with &lt;/div&gt; the tutorial notes.</p></div>'))
      .toBe('Close it with </div> the tutorial notes.');
    // Several quoted pairs, still prose.
    expect(cleanFeedText('<p>The snippet was &lt;b&gt;bold&lt;/b&gt; then &lt;i&gt;italic&lt;/i&gt;.</p>'))
      .toBe('The snippet was <b>bold</b> then <i>italic</i>.');
  });

  it('wholly encoded HTML is decoded — single and double layers', () => {
    expect(cleanFeedText('&lt;p&gt;Council approved the budget.&lt;/p&gt;'))
      .toBe('Council approved the budget.');
    expect(cleanFeedText('&amp;lt;p&amp;gt;Council approved the budget.&amp;lt;/p&amp;gt;'))
      .toBe('Council approved the budget.');
  });

  it('a wholly encoded field drops the elements it encodes, including scripts', () => {
    const text = cleanFeedText(
      '&lt;p&gt;The premier opened the clinic.&lt;/p&gt;'
      + '&lt;script src="https://cdn.example/x.js"&gt;&lt;/script&gt;'
    );
    expect(text).toBe('The premier opened the clinic.');
    expect(text).not.toContain('cdn.example');
  });

  it('mixed structure keeps the encoded part literal — ambiguity preserves text', () => {
    // A real <div> makes this HTML. The encoded run inside it is therefore
    // treated as quoted text rather than promoted into elements.
    expect(cleanFeedText('<div>&lt;p&gt;Quoted markup in a story.&lt;/p&gt;</div>'))
      .toBe('<p>Quoted markup in a story.</p>');
  });

  it('a lone quoted closing tag in bare text is kept, not erased', () => {
    // No elements before OR after decoding, so decoding would achieve nothing
    // structural and would delete the quotation. The original is kept.
    expect(cleanFeedText('The example ended with &lt;/p&gt;.'))
      .toBe('The example ended with </p>.');
    expect(cleanFeedText('Escape it as &lt;/table&gt; in the copy.'))
      .toBe('Escape it as </table> in the copy.');
  });

  it('real script and style elements are still removed', () => {
    expect(cleanFeedText('<p>Story.</p><script>bad()</script><style>.x{}</style>'))
      .toBe('Story.');
  });
});

// ---------------------------------------------------------------------------
// Whole-field decoding policy, as a matrix.
//
// The defect this closes: "decoding produces elements" was accepted as proof
// that a field was encoded markup. Bare prose quotes paired tags too, so that
// proof promoted sentences into HTML — and, for a quoted <script>, into an
// executable element that was then stripped along with the sentence's subject.
//
// The policy is structural and carries no exception for any word, publisher or
// party: decode only a field that is markup in its entirety.
// ---------------------------------------------------------------------------

interface DecodingCase { name: string; input: string; expected: string }

const DECODING_MATRIX: DecodingCase[] = [
  // --- plain text --------------------------------------------------------
  { name: 'plain text, no markup at all',
    input: 'The council met on Tuesday.',
    expected: 'The council met on Tuesday.' },
  { name: 'plain text with a named entity',
    input: 'Roads &amp; Transport tabled the plan.',
    expected: 'Roads & Transport tabled the plan.' },

  // --- real HTML ---------------------------------------------------------
  { name: 'real HTML, nothing quoted',
    input: '<p>The mayor tabled the budget.</p>',
    expected: 'The mayor tabled the budget.' },
  { name: 'real HTML quoting an OPENING tag',
    input: '<p>Use &lt;strong&gt; for emphasis.</p>',
    expected: 'Use <strong> for emphasis.' },
  { name: 'real HTML quoting a CLOSING tag',
    input: '<p>The example ended with &lt;/p&gt;.</p>',
    expected: 'The example ended with </p>.' },
  { name: 'real HTML quoting a PAIRED tag',
    input: '<p>The snippet was &lt;b&gt;bold&lt;/b&gt; throughout.</p>',
    expected: 'The snippet was <b>bold</b> throughout.' },

  // --- wholly encoded ----------------------------------------------------
  { name: 'single-encoded, wholly markup',
    input: '&lt;p&gt;Council approved the budget.&lt;/p&gt;',
    expected: 'Council approved the budget.' },
  { name: 'double-encoded, wholly markup',
    input: '&amp;lt;p&amp;gt;Council approved the budget.&amp;lt;/p&amp;gt;',
    expected: 'Council approved the budget.' },
  { name: 'single-encoded, several elements and a script',
    input: '&lt;span&gt;Premier opens the clinic&lt;/span&gt;'
      + '&lt;div&gt;&lt;script src="https://cdn.example/x.js"&gt;&lt;/script&gt;&lt;/div&gt;'
      + '&lt;p&gt;It opens on Monday.&lt;/p&gt;',
    expected: 'Premier opens the clinic It opens on Monday.' },

  // --- bare prose quoting tags -------------------------------------------
  { name: 'bare prose quoting an OPENING known tag',
    input: 'The guide says to write &lt;strong&gt; before the word.',
    expected: 'The guide says to write <strong> before the word.' },
  { name: 'bare prose quoting a CLOSING known tag',
    input: 'The example ended with &lt;/p&gt;.',
    expected: 'The example ended with </p>.' },
  { name: 'bare prose quoting a PAIRED known tag',
    input: 'The placard read &lt;ANC&gt; beside the example &lt;b&gt;vote&lt;/b&gt;.',
    expected: 'The placard read <ANC> beside the example <b>vote</b>.' },
  { name: 'bare prose quoting a PAIRED script tag',
    input: 'The defacement injected &lt;script&gt;alert(1)&lt;/script&gt; into the page.',
    expected: 'The defacement injected <script>alert(1)</script> into the page.' },
  { name: 'bare prose quoting an UNKNOWN tag only',
    input: 'The placard read &lt;ANC&gt; outside the council.',
    expected: 'The placard read <ANC> outside the council.' },
  { name: 'bare prose mixing known and unknown tag names',
    input: 'Both &lt;EFF&gt; and &lt;i&gt;italics&lt;/i&gt; appeared on the slide.',
    expected: 'Both <EFF> and <i>italics</i> appeared on the slide.' },
  { name: 'double-encoded bare prose quoting a pair',
    input: 'The sign said &amp;lt;b&amp;gt;vote&amp;lt;/b&amp;gt; in red.',
    expected: 'The sign said <b>vote</b> in red.' },

  // --- prose positioned around an encoded fragment ------------------------
  { name: 'prose BEFORE an encoded fragment',
    input: 'The council said &lt;p&gt;the plan stands&lt;/p&gt;',
    expected: 'The council said <p>the plan stands</p>' },
  { name: 'prose AFTER an encoded fragment',
    input: '&lt;p&gt;the plan stands&lt;/p&gt; the council said.',
    expected: '<p>the plan stands</p> the council said.' },
  { name: 'prose BEFORE AND AFTER an encoded fragment',
    input: 'It read &lt;p&gt;the plan stands&lt;/p&gt; on the notice.',
    expected: 'It read <p>the plan stands</p> on the notice.' },

  // --- parser repair: a tidy repaired tree is not evidence ----------------
  { name: 'LEADING unknown tag must not swallow the sentence',
    input: '&lt;ANC&gt; announced a plan &lt;b&gt;today&lt;/b&gt;.',
    expected: '<ANC> announced a plan <b>today</b>.' },
  { name: 'LEADING unclosed known tag must not swallow the sentence',
    input: '&lt;b&gt; is the opening tag; close paragraphs with &lt;/p&gt;.',
    expected: '<b> is the opening tag; close paragraphs with </p>.' },
  { name: 'a lone quoted OPENING tag is preserved',
    input: '&lt;ANC&gt;',
    expected: '<ANC>' },
  { name: 'TRAILING unclosed known tag is preserved',
    input: 'Council met and adjourned &lt;b&gt;',
    expected: 'Council met and adjourned <b>' },
  { name: 'TRAILING quoted closing tag is preserved',
    input: 'Council met and adjourned &lt;/b&gt;',
    expected: 'Council met and adjourned </b>' },
  { name: 'MISMATCHED pair is preserved',
    input: '&lt;b&gt;text&lt;/i&gt;',
    expected: '<b>text</i>' },
  { name: 'unknown wrapper with a matched unknown pair is preserved',
    input: '&lt;ANC&gt;text&lt;/ANC&gt;',
    expected: '<ANC>text</ANC>' },
  { name: 'unknown wrapper around a known pair is preserved',
    input: '&lt;ANC&gt;&lt;b&gt;x&lt;/b&gt;&lt;/ANC&gt;',
    expected: '<ANC><b>x</b></ANC>' },
  { name: 'matched known pair followed by prose is preserved',
    input: '&lt;b&gt;x&lt;/b&gt; then the council spoke.',
    expected: '<b>x</b> then the council spoke.' },
  { name: 'DOUBLE-encoded leading unknown tag is preserved',
    input: '&amp;lt;ANC&amp;gt; announced &amp;lt;b&amp;gt;today&amp;lt;/b&amp;gt;.',
    expected: '<ANC> announced <b>today</b>.' },
  { name: 'DOUBLE-encoded wholly markup with two elements is decoded',
    input: '&amp;lt;p&amp;gt;First.&amp;lt;/p&amp;gt;&amp;lt;p&amp;gt;Second.&amp;lt;/p&amp;gt;',
    expected: 'First. Second.' },

  // --- empty elements, void elements, repetition and depth ----------------
  { name: 'an EMPTY unknown element does not bypass the preservation decision',
    input: '&lt;ANC&gt;&lt;/ANC&gt;&lt;b&gt;vote&lt;/b&gt;',
    expected: '<ANC></ANC><b>vote</b>' },
  { name: 'an empty unknown element alone is preserved',
    input: '&lt;ANC&gt;&lt;/ANC&gt;',
    expected: '<ANC></ANC>' },
  { name: 'a VOID element needs no closing tag inside wholly encoded markup',
    input: '&lt;p&gt;First line&lt;br&gt;Second line&lt;/p&gt;',
    expected: 'First line Second line' },
  { name: 'a void element beside a closed element is still wholly markup',
    input: '&lt;p&gt;Caption text&lt;/p&gt;&lt;img src="x.jpg"&gt;',
    expected: 'Caption text' },
  { name: 'IMPLICITLY closed tags are ambiguous and preserved',
    input: '&lt;p&gt;one&lt;p&gt;two',
    expected: '<p>one<p>two' },
  { name: 'repeated sibling elements decode when each is explicitly closed',
    input: '&lt;p&gt;One.&lt;/p&gt;&lt;p&gt;Two.&lt;/p&gt;&lt;p&gt;Three.&lt;/p&gt;&lt;p&gt;Four.&lt;/p&gt;',
    expected: 'One. Two. Three. Four.' },
  { name: 'deep nesting decodes when every level is explicitly closed',
    input: '&lt;div&gt;&lt;div&gt;&lt;blockquote&gt;&lt;p&gt;&lt;b&gt;Deep.&lt;/b&gt;&lt;/p&gt;'
      + '&lt;/blockquote&gt;&lt;/div&gt;&lt;/div&gt;',
    expected: 'Deep.' },
  { name: 'deep nesting with ONE unclosed level is preserved',
    input: '&lt;div&gt;&lt;div&gt;&lt;p&gt;Deep.&lt;/p&gt;&lt;/div&gt;',
    expected: '<div><div><p>Deep.</p></div>' },

  { name: 'a PARSER-INSERTED element is not evidence of publisher structure',
    // parse5 inserts <tbody> that the source never wrote. It has no source
    // location at all, so it cannot vouch for the field.
    input: '&lt;table&gt;&lt;tr&gt;&lt;td&gt;R2m&lt;/td&gt;&lt;/tr&gt;&lt;/table&gt;',
    expected: '<table><tr><td>R2m</td></tr></table>' },

  // --- documented, unavoidable ambiguity ----------------------------------
  { name: 'a field that is ONLY a quoted pair is indistinguishable from a body',
    input: '&lt;b&gt;vote&lt;/b&gt;',
    expected: 'vote' },
];

describe('whole-field decoding policy', () => {
  it.each(DECODING_MATRIX)('$name', ({ input, expected }) => {
    expect(cleanFeedText(input)).toBe(expected);
  });

  it('a real script element is still removed, beside a quoted one', () => {
    const text = cleanFeedText(
      '<p>The defacement injected &lt;script&gt;alert(1)&lt;/script&gt; into the page.</p>'
      + '<script>realBad()</script>'
    );
    expect(text).toBe('The defacement injected <script>alert(1)</script> into the page.');
    expect(text).not.toContain('realBad');
  });

  it('a real script element is still removed from bare prose that quotes one', () => {
    const text = cleanFeedText(
      'The defacement injected &lt;script&gt;alert(1)&lt;/script&gt; into the page.'
      + '<script>realBad()</script>'
    );
    expect(text).toContain('<script>alert(1)</script>');
    expect(text).not.toContain('realBad');
  });
});

describe('lone quoted opening tags are preserved', () => {
  // Condition 2 (an escaped closing tag with a known name must exist) rejects
  // these before any decode is attempted. Condition 4 now rejects them too,
  // because it judges EVERY element rather than only text-bearing ones — so
  // removing condition 2 alone no longer changes the result here. Condition 2
  // is retained as a pre-parse short-circuit; the mutation report says so.
  it('a lone quoted opening tag survives', () => {
    expect(cleanFeedText('&lt;ANC&gt;')).toBe('<ANC>');
    expect(cleanFeedText('&lt;b&gt;')).toBe('<b>');
    expect(cleanFeedText('The sign read &lt;VOTE&gt;')).toBe('The sign read <VOTE>');
  });

  it('a field escaping only SELF-CLOSING tags is preserved literally', () => {
    // No escaped closing tag exists, so the field is never decoded. This is
    // the documented self-closing-only limitation, asserted rather than left
    // to prose.
    expect(cleanFeedText('Line one&lt;br/&gt;Line two')).toBe('Line one<br/>Line two');
    expect(cleanFeedText('Photo &lt;img src="x.jpg"/&gt; follows.')).toBe('Photo <img src="x.jpg"/> follows.');
  });

  it('a STANDALONE self-closing field keeps its literal text', () => {
    // These are the cases the matrix previously missed. Each decodes to a
    // single VOID element that carries no text, so conditions 3 and 4 both
    // approve — condition 4 exempts void elements from needing a close, and
    // there is no stray text for condition 3 to object to. Only condition 2,
    // which requires an escaped CLOSING tag before any decode is attempted,
    // stops the field from being emptied. Removing condition 2 alone turns
    // both of these into ''.
    expect(cleanFeedText('&lt;br/&gt;')).toBe('<br/>');
    expect(cleanFeedText('&lt;img src="x.jpg"/&gt;')).toBe('<img src="x.jpg"/>');
  });
});

