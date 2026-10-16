import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { discoverNameSurfaces, observeCorpusSource } from '@/lib/entities/corpus-discovery';
import type { ObservationSource } from '@/lib/entities/surface-observations';

// ---------------------------------------------------------------------------
// Synthetic-text regression tests for corpus name-surface discovery and
// observation generation. These pin position tracking, context-window
// alignment, emoji / Unicode handling, deduplication, and output invariants.
// ---------------------------------------------------------------------------

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Build a minimal ObservationSource with overridable defaults. */
function src(overrides: Partial<ObservationSource> & { text: string }): ObservationSource {
  return {
    sourceIdentity: 'articles',
    sourceRecordId: 'test-record-1',
    sourceUrl: 'https://example.com/article/1',
    sourceClass: 'news',
    sourceSha256: sha256(overrides.text),
    pageStart: 1,
    pageEnd: 3,
    publishedAt: '2026-10-12T08:00:00.000Z',
    ...overrides,
  };
}

/** Parse the windowStart encoded after the final colon in a sourceRecordId. */
function windowStartFrom(observation: { sourceRecordId: string }): number {
  const lastColon = observation.sourceRecordId.lastIndexOf(':');
  return parseInt(observation.sourceRecordId.slice(lastColon + 1), 10);
}

/** Reconcile the saved context against the original text using the window offset. */
function reconcileContext(
  observation: { text: string; sourceRecordId: string },
  originalText: string,
) {
  const ws = windowStartFrom(observation);
  const chars = Array.from(originalText);
  const expected = chars.slice(ws, ws + 1800).join('');
  expect(observation.text).toBe(expected);
}

/** Verify the name span inside the saved context matches. */
function nameSpanMatches(observation: { text: string; name: string; start: number; end: number }) {
  const chars = Array.from(observation.text);
  expect(chars.slice(observation.start, observation.end).join('')).toBe(observation.name);
}

// ---------------------------------------------------------------------------
// discoverNameSurfaces
// ---------------------------------------------------------------------------
describe('discoverNameSurfaces', () => {
  it('finds "John Smith" and "Jane Doe" from a two-name sentence', () => {
    const surfaces = discoverNameSurfaces('John Smith and Jane Doe attended.');
    expect(surfaces).toEqual(['John Smith', 'Jane Doe']);
  });

  it('captures standalone ANC and DA as acronyms', () => {
    const surfaces = discoverNameSurfaces('ANC and DA voted.');
    expect(surfaces).toContain('ANC');
    expect(surfaces).toContain('DA');
  });

  it('does not capture an acronym embedded inside a longer word', () => {
    // "ANC" sits inside "FINANCED" — the boundary assertions prevent matching.
    const surfaces = discoverNameSurfaces('The FINANCED bill passed.');
    expect(surfaces).not.toContain('ANC');
  });

  it('returns each surface string exactly once', () => {
    const surfaces = discoverNameSurfaces('John Smith met John Smith.');
    const occurrences = surfaces.filter(s => s === 'John Smith');
    expect(occurrences).toHaveLength(1);
  });

  it('retains accents and apostrophes in multiword names', () => {
    const surfaces = discoverNameSurfaces("Jos\u00e9 O\u2019Sullivan spoke.");
    expect(surfaces).toContain("Jos\u00e9 O\u2019Sullivan");
  });

  it('retains repeated source spacing inside a name', () => {
    expect(discoverNameSurfaces('Zoë  O’Sullivan spoke.')).toEqual(['Zoë  O’Sullivan']);
  });
});

// ---------------------------------------------------------------------------
// observeCorpusSource
// ---------------------------------------------------------------------------
describe('observeCorpusSource', () => {
  describe('position tracking', () => {
    it('captures a name at code-point position 1199 with windowStart=0', () => {
      // Pad with a non-letter character so the name-regex lookbehind passes.
      const pad = '0'.repeat(1199);
      const text = pad + 'John Smith padding';
      const observations = [...observeCorpusSource(src({ text }))];
      expect(observations).toHaveLength(1);
      const obs = observations[0];
      expect(obs.name).toBe('John Smith');
      expect(windowStartFrom(obs)).toBe(0);
      reconcileContext(obs, text);
      nameSpanMatches(obs);
    });

    it('captures a name at code-point position 1399 with windowStart=1000', () => {
      const pad = '0'.repeat(1399);
      const text = pad + 'Jane Doe padding';
      const observations = [...observeCorpusSource(src({ text }))];
      expect(observations).toHaveLength(1);
      const obs = observations[0];
      expect(obs.name).toBe('Jane Doe');
      expect(windowStartFrom(obs)).toBe(1000);
      reconcileContext(obs, text);
      nameSpanMatches(obs);
    });

    it('captures a name at code-point position 1799 with windowStart=1000', () => {
      const pad = '0'.repeat(1799);
      const text = pad + 'Bob Jones padding';
      const observations = [...observeCorpusSource(src({ text }))];
      expect(observations).toHaveLength(1);
      const obs = observations[0];
      expect(obs.name).toBe('Bob Jones');
      expect(windowStartFrom(obs)).toBe(1000);
      reconcileContext(obs, text);
      nameSpanMatches(obs);
    });

    it('captures three names at 1199, 1399 and 1799 as three distinct observations', () => {
      // Build text so names land at exact code-point positions.
      // Pad with '0' (digit, not a letter) so the name-regex lookbehind passes.
      const head = '0'.repeat(1199) + 'John Smith ';
      // head is 1199 + 10 + 1 = 1210 code points. Need 1399 - 1210 = 189 more.
      const mid = '0'.repeat(189) + 'Jane Doe ';
      // head+mid: 1210 + 189 + 8 + 1 = 1408. Need 1799 - 1408 = 391 more.
      const tail = '0'.repeat(391) + 'Bob Jones';
      const text = head + mid + tail;
      const observations = [...observeCorpusSource(src({ text }))];
      expect(observations).toHaveLength(3);
      expect(observations.map(o => o.name)).toEqual(['John Smith', 'Jane Doe', 'Bob Jones']);
      expect(windowStartFrom(observations[0])).toBe(0);
      expect(windowStartFrom(observations[1])).toBe(1000);
      expect(windowStartFrom(observations[2])).toBe(1000);
      for (const obs of observations) {
        reconcileContext(obs, text);
        nameSpanMatches(obs);
      }
    });
  });

  describe('emoji and Unicode', () => {
    it('preserves correct code-point offsets when an emoji precedes a name', () => {
      // 🔥 is U+1F525 — two UTF-16 code units, one code point.
      const text = '\uD83D\uDD25John Smith spoke.';
      const observations = [...observeCorpusSource(src({ text }))];
      expect(observations).toHaveLength(1);
      const obs = observations[0];
      // The emoji is 1 code point; "John Smith" starts at code point 1.
      expect(obs.start).toBe(1);
      expect(obs.end).toBe(11); // "John Smith" is 10 code points
      reconcileContext(obs, text);
      nameSpanMatches(obs);
    });

    it('preserves accented characters in observation name and context', () => {
      const text = 'Jos\u00e9 F\u016bk\u00eel\u00e9 attended.';
      const observations = [...observeCorpusSource(src({ text }))];
      expect(observations).toHaveLength(1);
      const obs = observations[0];
      expect(obs.name).toBe('Jos\u00e9 F\u016bk\u00eel\u00e9');
      reconcileContext(obs, text);
      nameSpanMatches(obs);
    });
  });

  describe('duplicate occurrences', () => {
    it('keeps two occurrences of the same name as two distinct observations', () => {
      const text = 'John Smith spoke first. John Smith replied.';
      const observations = [...observeCorpusSource(src({ text }))];
      const smiths = observations.filter(o => o.name === 'John Smith');
      expect(smiths).toHaveLength(2);
      // Distinct ids prove separate observations.
      expect(smiths[0].id).not.toBe(smiths[1].id);
      // Different start positions within their contexts.
      expect(smiths[0].start).not.toBe(smiths[1].start);
      for (const obs of observations) {
        reconcileContext(obs, text);
        nameSpanMatches(obs);
      }
    });
  });

  describe('span at source boundary', () => {
    it('retains the exact span when the name ends at the end of the source', () => {
      const text = 'The speaker was John Smith';
      const observations = [...observeCorpusSource(src({ text }))];
      expect(observations).toHaveLength(1);
      const obs = observations[0];
      nameSpanMatches(obs);
      // The name ends at the last code point of the context window.
      const contextChars = Array.from(obs.text);
      expect(obs.end).toBe(contextChars.length);
      reconcileContext(obs, text);
    });
  });

  describe('output invariants', () => {
    it('sets state=unresolved and clientVisible=false on every observation', () => {
      const text = 'John Smith and Jane Doe attended.';
      const observations = [...observeCorpusSource(src({ text }))];
      expect(observations).toHaveLength(2);
      for (const obs of observations) {
        expect(obs.state).toBe('unresolved');
        expect(obs.clientVisible).toBe(false);
      }
    });

    it('preserves source fields through the pipeline', () => {
      const s = src({
        text: 'John Smith spoke.',
        sourceUrl: 'https://example.com/specific/article',
        publishedAt: '2026-10-01T12:00:00.000Z',
        pageStart: 7,
        pageEnd: 9,
      });
      const observations = [...observeCorpusSource(s)];
      expect(observations).toHaveLength(1);
      for (const obs of observations) {
        expect(obs.sourceUrl).toBe('https://example.com/specific/article');
        expect(obs.sourceSha256).toBe(s.sourceSha256);
        expect(obs.publishedAt).toBe('2026-10-01T12:00:00.000Z');
        expect(obs.pageStart).toBe(7);
        expect(obs.pageEnd).toBe(9);
      }
    });

    it('keeps stored context at or under 1800 Unicode code points', () => {
      // Build a source long enough to exercise the full 1800-point window.
      const pad = '.'.repeat(3000);
      const text = pad + 'John Smith padding';
      const observations = [...observeCorpusSource(src({ text }))];
      expect(observations).toHaveLength(1);
      for (const obs of observations) {
        const codePoints = Array.from(obs.text).length;
        expect(codePoints).toBeLessThanOrEqual(1800);
        reconcileContext(obs, text);
        nameSpanMatches(obs);
      }
    });
  });

  describe('size limit', () => {
    it('refuses source text longer than 1,000,000 code units', () => {
      const s = src({ text: 'x'.repeat(1_000_001) });
      expect(() => [...observeCorpusSource(s)]).toThrow('DISCOVERY_INPUT_TOO_LARGE');
    });

    it('accepts source text of exactly 1,000,000 code units', () => {
      // No names to match, but the generator should not throw on size.
      const s = src({ text: 'a'.repeat(1_000_000) });
      expect(() => [...observeCorpusSource(s)]).not.toThrow();
    });
  });
});
