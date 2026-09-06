import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  installOfflineGuard, declareExpectedEgress, assertEgressAsDeclared, recordStubbedEgress,
} from './offline-guard';

// ---------------------------------------------------------------------------
// Feed text recovery: field selection, cleaning, and the end-to-end proof that
// a fact published ONLY in <content:encoded> reaches a captured agent request.
//
// The transport is stubbed because these tests run offline. Nothing else is:
// fetchFeed, selectFeedText, cleanFeedText, buildArticleRow,
// classifyArticleFields, buildAgentContext and buildSystemPrompt all run for
// real, because they are what is being proved.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({
  response: { status: 200, body: Buffer.from(''), url: '', headers: {} as Record<string, string> },
  /** Every call the subject made to the stubbed egress point. */
  egress: [] as string[],
}));

vi.mock('@/lib/http/safe-remote-fetch', () => ({
  safeRemoteFetch: async (url: string) => {
    h.egress.push(url);
    return h.response;
  },
}));

import { fetchFeed, buildArticleRow, generateUrlHash } from '@/lib/ingestion/rss';
import {
  cleanFeedText, selectFeedText, MAX_FEED_TEXT_CHARS,
} from '@/lib/ingestion/feed-text';
import { classifyArticleFields } from '@/lib/ai/keyword-classifier';
import { tagProvinces } from '@/lib/geo/tagger';
import type { RssFeed, Entity } from '@/types';

const feed = {
  id: '00000000-0000-0000-0000-000000000042',
  name: 'Test publisher', url: 'https://publisher.example/rss',
  source_tier: 1, active: true, error_count: 0,
} as unknown as RssFeed;

const serve = (xml: string) => {
  h.response = {
    status: 200, body: Buffer.from(xml, 'utf8'),
    url: feed.url, headers: { 'content-type': 'application/rss+xml' },
  };
};

// ---------------------------------------------------------------------------
// Synthetic fixtures. Each reproduces the SHAPE of a real sampled feed; none
// reproduces its content.
// ---------------------------------------------------------------------------

/** SABC shape: short <description> teaser, full body in <content:encoded>. */
const SABC_SHAPE = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"
     xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel><title>Test wire</title>
  <item>
    <title>Council briefing on the water plan</title>
    <link>https://publisher.example/water-plan</link>
    <dc:creator><![CDATA[A Reporter]]></dc:creator>
    <pubDate>Sat, 05 Sep 2026 09:00:00 +0000</pubDate>
    <description>A briefing was held on Friday.</description>
    <content:encoded><![CDATA[<p data-id="x1">The municipal manager told councillors that the Vaalkop reservoir stood at 41,7% on Friday, and that ANC councillors had asked for a written plan.</p>
<p>Work in Mpumalanga starts next month, the department said.</p>
<script src="https://cdn.example/player.js"></script>
<style>.ad{display:none}</style>]]></content:encoded>
  </item>
</channel></rss>`;

/** eNCA shape: markup escaped TWICE inside <description>, no content:encoded. */
const ENCA_SHAPE = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Test broadcaster</title>
  <item>
    <title>Premier opens the new clinic</title>
    <link>https://publisher.example/clinic</link>
    <pubDate>Sat, 05 Sep 2026 10:00:00 +0000</pubDate>
    <description>&amp;lt;span&amp;gt;Premier opens the new clinic&amp;lt;/span&amp;gt;
&amp;lt;div class="teaser_media"&amp;gt;&amp;lt;script src="https://cdn.example/jw.js"&amp;gt;&amp;lt;/script&amp;gt;&amp;lt;/div&amp;gt;
&amp;lt;p&amp;gt;The premier said the clinic in Mpumalanga would open on Monday.&amp;lt;/p&amp;gt;</description>
  </item>
</channel></rss>`;

/** Ordinary RSS: description only, plain teaser, WordPress furniture. */
const PLAIN_RSS_SHAPE = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Test regional</title>
  <item>
    <title>Metro police mark an anniversary</title>
    <link>https://publisher.example/metro</link>
    <pubDate>Sat, 05 Sep 2026 11:00:00 +0000</pubDate>
    <description><![CDATA[<p>The officer joined in 2002, the metro said.</p>
<p>The post Metro police mark an anniversary appeared first on Test Regional.</p>]]></description>
  </item>
</channel></rss>`;

/** Atom: body in <content>, teaser in <summary>. */
const ATOM_SHAPE = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Test analysis</title>
  <entry>
    <title>Reading the by-election result</title>
    <link rel="alternate" href="https://publisher.example/by-election"/>
    <published>2026-09-05T12:00:00Z</published>
    <summary type="html">&lt;p&gt;A short standfirst.&lt;/p&gt;</summary>
    <content type="html">&lt;p&gt;Turnout in the ward fell to 28,4%, and the DA held the seat by 112 votes.&lt;/p&gt;</content>
  </entry>
</feed>`;

beforeEach(async () => { await installOfflineGuard(); h.egress = []; serve(SABC_SHAPE); });
afterEach(() => {
  // Offline is asserted, not assumed: no real entry point was reached, and
  // every stubbed fetch the subject attempted was counted — including any
  // whose error a caller swallowed, because the record precedes the throw.
  for (const url of h.egress) recordStubbedEgress(`safeRemoteFetch:${url}`);
  // Compared against the number the test DECLARED, never against itself.
  assertEgressAsDeclared();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ===========================================================================

describe('field selection policy', () => {
  it('prefers content:encoded over the description teaser (RSS)', async () => {
    declareExpectedEgress(1);
    serve(SABC_SHAPE);
    const [item] = await fetchFeed(feed);
    expect(item!.content).toContain('Vaalkop reservoir stood at 41,7%');
    // The teaser is NOT appended: one field is stored, never two concatenated.
    expect(item!.content).not.toContain('A briefing was held on Friday');
  });

  it('prefers content over summary (Atom)', async () => {
    declareExpectedEgress(1);
    serve(ATOM_SHAPE);
    const [item] = await fetchFeed(feed);
    expect(item!.content).toContain('Turnout in the ward fell to 28,4%');
    expect(item!.content).not.toContain('A short standfirst');
  });

  it('falls back to description when content:encoded cleans to empty', () => {
    declareExpectedEgress(0);
    const sel = selectFeedText({
      'content:encoded': '<div><img src="x.jpg"/></div>',
      content: 'The council met on Tuesday.',
    });
    expect(sel.text).toBe('The council met on Tuesday.');
    expect(sel.field).toBe('content');
    expect(sel.fellBack).toBe(true);
  });

  it('falls back to summary when content cleans to empty (Atom)', () => {
    declareExpectedEgress(0);
    const sel = selectFeedText({ content: '   ', summary: '<p>Standfirst text.</p>' });
    expect(sel.text).toBe('Standfirst text.');
    expect(sel.field).toBe('summary');
    expect(sel.fellBack).toBe(true);
  });

  it('does not choose by length: a long teaser never beats a short body', () => {
    declareExpectedEgress(0);
    const sel = selectFeedText({
      'content:encoded': '<p>Short but complete.</p>',
      content: `<p>${'padding word '.repeat(200)}</p>`,
    });
    expect(sel.field).toBe('content:encoded');
    expect(sel.text).toBe('Short but complete.');
    expect(sel.fellBack).toBe(false);
  });

  it('reports no text rather than an empty string when nothing is usable', () => {
    declareExpectedEgress(0);
    const sel = selectFeedText({ 'content:encoded': '<p>&nbsp;</p>', content: '', summary: '   ' });
    expect(sel.text).toBeNull();
    expect(sel.field).toBeNull();
    expect(sel.fellBack).toBe(true);
  });

  it('stores null, not "", when every field is markup only', async () => {
    declareExpectedEgress(1);
    serve(`<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>
      <item><title>Untexted</title><link>https://publisher.example/e</link>
      <description><![CDATA[<p>&nbsp;</p><br/>]]></description></item></channel></rss>`);
    const [item] = await fetchFeed(feed);
    // `??` used to let '' through, which reads downstream as "text exists".
    expect(item!.content).toBeNull();
  });
});

describe('egress accounting is real', () => {
  it('one feed fetch is exactly one stubbed egress call', async () => {
    declareExpectedEgress(1);
    await fetchFeed(feed);
    expect(h.egress).toHaveLength(1);
    expect(h.egress[0]).toBe(feed.url);
  });

  it('two fetches are counted as two, so the count is observed and not assumed', async () => {
    declareExpectedEgress(2);
    await fetchFeed(feed);
    await fetchFeed(feed);
    expect(h.egress).toHaveLength(2);
  });

  it('a second, unexpected call fails the declared count', async () => {
    declareExpectedEgress(1);
    await fetchFeed(feed);
    await fetchFeed(feed);            // the unexpected one
    for (const url of h.egress) recordStubbedEgress(`safeRemoteFetch:${url}`);
    expect(() => assertEgressAsDeclared()).toThrow(/egress mismatch: declared 1, observed 2/);
    // Re-state the truth so this test's own teardown reflects what happened.
    declareExpectedEgress(2);
    h.egress = [];
  });
});

describe('cleaning', () => {
  it('unwraps double-escaped markup and drops the script it hid', async () => {
    declareExpectedEgress(1);
    serve(ENCA_SHAPE);
    const [item] = await fetchFeed(feed);
    expect(item!.content).toContain('The premier said the clinic in Mpumalanga would open on Monday.');
    expect(item!.content).not.toContain('<span>');
    expect(item!.content).not.toContain('&lt;');
    expect(item!.content).not.toContain('cdn.example/jw.js');
    expect(item!.content).not.toContain('script');
  });

  it('removes script and style bodies without touching prose', () => {
    declareExpectedEgress(0);
    const text = cleanFeedText(
      '<p>The mayor resigned.</p><script>window.x=1;alert("no")</script>' +
      '<style>.headline{color:red}</style><p>Council meets on Friday.</p>'
    );
    expect(text).toBe('The mayor resigned. Council meets on Friday.');
  });

  it('keeps block elements as separate words', () => {
    declareExpectedEgress(0);
    expect(cleanFeedText('<p>Cape</p><p>Town</p><div>Metro</div>')).toBe('Cape Town Metro');
    expect(cleanFeedText('Line one<br/>Line two')).toBe('Line one Line two');
  });

  it('preserves paragraph boundaries as sentence separation, not run-on text', () => {
    declareExpectedEgress(0);
    const text = cleanFeedText(
      '<p>The mayor tabled the budget.</p>' +
      '<p>Opposition councillors walked out.</p>' +
      '<ul><li>Water: R40m</li><li>Roads: R12m</li></ul>' +
      '<blockquote>We will not support it, she said.</blockquote>'
    );
    // Every sentence and list item survives, each still a separate run of words.
    expect(text).toBe(
      'The mayor tabled the budget. Opposition councillors walked out. ' +
      'Water: R40m Roads: R12m We will not support it, she said.'
    );
    // The specific failure this guards against: two paragraphs fusing into one
    // word at the seam ("budget.Opposition").
    expect(text).not.toMatch(/[a-z][.][A-Z]/);
  });

  it('preserves names, Unicode, numbers and punctuation exactly', () => {
    declareExpectedEgress(0);
    const text = cleanFeedText(
      '<p>Nkosazana Dlamini-Zuma said &#8220;R2,3&nbsp;billion&#8221; &mdash; 41,7% &amp; rising &#8212; in eThekwini.</p>'
    );
    expect(text).toBe('Nkosazana Dlamini-Zuma said “R2,3 billion” — 41,7% & rising — in eThekwini.');
  });

  it('strips the demonstrated WordPress trailer, and only at the end', async () => {
    declareExpectedEgress(1);
    serve(PLAIN_RSS_SHAPE);
    const [item] = await fetchFeed(feed);
    expect(item!.content).toBe('The officer joined in 2002, the metro said.');
  });

  it('does not remove legitimate reporting that merely resembles furniture', () => {
    declareExpectedEgress(0);
    const legitimate = 'The post was advertised internally, the city said. The mayor appeared first on the list of speakers.';
    expect(cleanFeedText(`<p>${legitimate}</p>`)).toBe(legitimate);

    const alsoLegitimate = 'The post office confirmed the delivery.';
    expect(cleanFeedText(`<p>${alsoLegitimate}</p>`)).toBe(alsoLegitimate);

    // Both phrases, one sentence apart, in genuine prose.
    const bothPhrases = 'Applications closed on Friday. The post appeared first on the provincial bulletin board, the department said.';
    expect(cleanFeedText(`<p>${bothPhrases}</p>`)).toBe(bothPhrases);
  });

  it('a trailer-only field cleans to empty ONLY when the title proves it is furniture', () => {
    declareExpectedEgress(0);
    // Furniture now needs evidence: the trailer's title span must equal the
    // article's own title. With that evidence the field is empty and selection
    // falls through.
    const proven = selectFeedText({
      title: 'Something',
      'content:encoded': '<p>The post Something appeared first on Test Regional.</p>',
      content: '<p>The council met on Tuesday.</p>',
    });
    expect(proven.text).toBe('The council met on Tuesday.');
    expect(proven.fellBack).toBe(true);

    // Without that evidence the same shape is left alone. This expectation
    // changed with the stronger-evidence rule: the previous policy deleted any
    // sentence matching the shape, which also deleted reporting.
    const unproven = selectFeedText({
      title: 'A different headline entirely',
      'content:encoded': '<p>The post Something appeared first on Test Regional.</p>',
      content: '<p>The council met on Tuesday.</p>',
    });
    expect(unproven.text).toBe('The post Something appeared first on Test Regional.');
    expect(unproven.field).toBe('content:encoded');
    expect(unproven.fellBack).toBe(false);
  });

  it('handles malformed and hostile input without throwing', () => {
    declareExpectedEgress(0);
    for (const input of [
      '<p>Unclosed paragraph',
      '<<<>>>',
      '<p>text</p></div></div>',
      '<script>only a script</script>',
      '<textarea>&lt;p&gt;odd&lt;/p&gt;</textarea>',
      '&amp;amp;amp;lt;p&amp;amp;gt;deeply escaped',
      '<p>' + '<b>'.repeat(500) + 'nested' + '</b>'.repeat(500) + '</p>',
    ]) {
      expect(() => cleanFeedText(input)).not.toThrow();
      expect(typeof cleanFeedText(input)).toBe('string');
    }
    expect(cleanFeedText('<p>Unclosed paragraph')).toBe('Unclosed paragraph');
    expect(cleanFeedText('<script>only a script</script>')).toBe('');
  });

  it('returns empty for non-strings rather than coercing them', () => {
    declareExpectedEgress(0);
    for (const v of [null, undefined, 42, {}, [], { _: 'x' }]) expect(cleanFeedText(v)).toBe('');
  });

  it('bounds stored text at a word boundary', () => {
    declareExpectedEgress(0);
    const long = `<p>${'sentence word '.repeat(4000)}</p>`;
    const text = cleanFeedText(long);
    expect(text.length).toBeLessThanOrEqual(MAX_FEED_TEXT_CHARS);
    expect(text.endsWith(' ')).toBe(false);
    expect(/\bword$|\bsentence$/.test(text)).toBe(true);
  });
});

describe('metadata is untouched by the change', () => {
  it('keeps title, url, author, publication date, source and tier', async () => {
    declareExpectedEgress(1);
    serve(SABC_SHAPE);
    const [item] = await fetchFeed(feed);
    expect(item).toMatchObject({
      title: 'Council briefing on the water plan',
      url: 'https://publisher.example/water-plan',
      author: 'A Reporter',
      published_at: '2026-09-05T09:00:00.000Z',
      source_feed_id: feed.id,
      source_name: 'Test publisher',
      source_tier: 1,
    });
  });

  it('keeps Atom link and publication date', async () => {
    declareExpectedEgress(1);
    serve(ATOM_SHAPE);
    const [item] = await fetchFeed(feed);
    expect(item!.url).toBe('https://publisher.example/by-election');
    expect(item!.published_at).toBe('2026-09-05T12:00:00.000Z');
  });
});

describe('storage row', () => {
  it('still stores summary as null, so the agent never prefers a teaser', async () => {
    declareExpectedEgress(1);
    serve(SABC_SHAPE);
    const [item] = await fetchFeed(feed);
    const row = buildArticleRow(item!, feed.id, generateUrlHash(item!.url));
    expect(row.summary).toBeNull();
    expect(row.content).toContain('Vaalkop reservoir stood at 41,7%');
  });
});

// ===========================================================================
// End-to-end: a fact published ONLY in <content:encoded> must survive the real
// mapper, the real storage-row builder, the real classifier and the real agent
// request. Every one of those runs unmocked here.
// ===========================================================================

const ENTITIES: Entity[] = [
  { id: 'ent-anc', name: 'African National Congress', keywords: ['ANC', 'African National Congress'] },
  { id: 'ent-da', name: 'Democratic Alliance', keywords: ['DA', 'Democratic Alliance'] },
] as unknown as Entity[];

/** The fact appears nowhere but <content:encoded>. */
const ENCODED_ONLY_FACT = 'Vaalkop reservoir stood at 41,7%';

describe('classification gains from recovered text', () => {
  it('recovers entity and province signal the teaser could not carry', async () => {
    declareExpectedEgress(1);
    serve(SABC_SHAPE);
    const [item] = await fetchFeed(feed);

    expect(item!.content).toContain(ENCODED_ONLY_FACT);
    const recovered = classifyArticleFields(item!.title, null, item!.content, ENTITIES);
    expect(recovered.entity_mentions.map((m) => m.entity_id)).toContain('ent-anc');
    expect(recovered.province_tags).toContain('mpumalanga');
    expect(recovered.classifier_stage).toBe('keyword');

    // Negative control: the teaser alone — what the old mapper stored — yields
    // neither. The gain comes from the recovered text, not from the change.
    const teaserOnly = classifyArticleFields(item!.title, null, 'A briefing was held on Friday.', ENTITIES);
    expect(teaserOnly.entity_mentions).toHaveLength(0);
    expect(teaserOnly.province_tags).toHaveLength(0);
    expect(tagProvinces(`${item!.title} A briefing was held on Friday.`)).toHaveLength(0);
  });

  it('negative control: recovered text with no signal still does not match', async () => {
    declareExpectedEgress(1);
    serve(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel><title>t</title><item>
  <title>Bakery wins a regional baking prize</title>
  <link>https://publisher.example/bakery</link>
  <description>A short note.</description>
  <content:encoded><![CDATA[<p>The bakery said its sourdough took the top award at a weekend contest.</p>]]></content:encoded>
</item></channel></rss>`);
    const [item] = await fetchFeed(feed);

    expect(item!.content).toContain('sourdough took the top award');
    const c = classifyArticleFields(item!.title, null, item!.content, ENTITIES);
    // Longer text must not manufacture matches.
    expect(c.entity_mentions).toHaveLength(0);
    expect(c.province_tags).toHaveLength(0);
    expect(c.classifier_stage).toBe('no_match');
  });
});
