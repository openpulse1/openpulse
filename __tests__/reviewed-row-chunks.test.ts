import { describe, expect, it } from 'vitest';
import { wholeSourceRowsExcerpt, WHOLE_SOURCE_ROWS_OMITTED } from '../lib/knowledge/provenance';
import { createHash } from 'node:crypto';
import { validateRowChunks, sealReviewedRows, hasValidatedReviewedRows } from '../scripts/lib/reviewed-row-chunks';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const pages = ['Province | value\nKZN | 16.57\n', 'WC | 12.34'];
const units = [
  { word_start: 0, word_end_exclusive: 3, sha256: hash('Province | value'), derivative_page: 1, original_page: 55 },
  { word_start: 3, word_end_exclusive: 6, sha256: hash('KZN | 16.57'), derivative_page: 1, original_page: 55 },
  { word_start: 6, word_end_exclusive: 9, sha256: hash('WC | 12.34'), derivative_page: 2, original_page: 56 },
];
const chunk = { text: 'Province | value KZN | 16.57 WC | 12.34', word_start: 0, word_end_exclusive: 9, source_spans: [
  { derivative_page: 1, original_page: 55, word_start: 0, word_end_exclusive: 6 },
  { derivative_page: 2, original_page: 56, word_start: 0, word_end_exclusive: 3 },
] };
describe('reviewed whole-source-line validation', () => {
  it('reconstructs exact original physical spans from parsed pages', () => {
    expect(() => validateRowChunks(pages, [55, 56], units, [chunk], 'source_line_rows_v1')).not.toThrow();
  });
  it('rejects a rehashed unit sidecar splitting the province label from its row', () => {
    const altered = [units[0], { ...units[1], word_end_exclusive: 4, sha256: hash('KZN') },
      { ...units[1], word_start: 4, sha256: hash('| 16.57') }, units[2]];
    expect(() => validateRowChunks(pages, [55, 56], altered, [chunk], 'source_line_rows_v1')).toThrow('SOURCE_LINE_BOUNDARIES');
  });
  it('rejects plausible but shifted page-local offsets', () => {
    const altered = structuredClone(chunk); altered.source_spans[1].word_start = 1;
    expect(() => validateRowChunks(pages, [55, 56], units, [altered], 'source_line_rows_v1')).toThrow('ROW_CHUNK_MISMATCH');
  });
  it('rejects omitted source words even when the candidate has matching internal hashes', () => {
    expect(() => validateRowChunks(pages, [55, 56], units.slice(0, 2), [chunk], 'source_line_rows_v1')).toThrow('UNIT_COVERAGE');
  });
  it('refuses an oversized source line without splitting it', () => {
    const text = Array(401).fill('word').join(' ');
    expect(() => validateRowChunks([text], [1], [{word_start: 0, word_end_exclusive: 401, sha256: hash(text), derivative_page: 1, original_page: 1}], [], 'source_line_rows_v1')).toThrow('ATOMIC_RECORD_BUDGET');
  });
});


describe('validated preparation seals', () => {
  it('rejects copied labels and mutation after exact-source validation', () => {
    const prepared = { parserVersion: 'pymupdf_text_v1', chunkerVersion: 'source_line_rows_v1', chunks: ['A whole row'] };
    expect(hasValidatedReviewedRows(prepared)).toBe(false);
    sealReviewedRows(prepared);
    expect(hasValidatedReviewedRows(prepared)).toBe(true);
    expect(hasValidatedReviewedRows({ ...prepared })).toBe(false);
    prepared.chunks[0] = 'Changed row';
    expect(hasValidatedReviewedRows(prepared)).toBe(false);
  });
});


describe('whole source row delivery allowance', () => {
  it('retains a full chunk at the limit and supplies no partial values beyond it', () => {
    const text = 'Province KZN; Count 1657; '.padEnd(4000, 'x');
    expect(wholeSourceRowsExcerpt(text)).toBe(text);
    expect(wholeSourceRowsExcerpt(text + 'x')).toBe(WHOLE_SOURCE_ROWS_OMITTED);
    expect(wholeSourceRowsExcerpt(text + 'x')).not.toContain('1657');
  });
});
