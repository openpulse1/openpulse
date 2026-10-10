import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { MAX_WHOLE_SOURCE_ROWS_CHARS } from '../../lib/knowledge/provenance';

const offset = z.number().int().nonnegative();
const range = z.object({ word_start: offset, word_end_exclusive: offset });
const unit = range.extend({ sha256: z.string(), derivative_page: z.number().int().positive(), original_page: z.number().int().positive() });
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
export const wordsOf = (s: string) => s.trim() ? s.trim().split(/\s+/u) : [];

/** Parse the already hash-checked bytes, never reopen an unverified path. */
export function extractReviewedPages(bytes: Buffer): string[] {
  const result = spawnSync('/usr/bin/python3', ['-c', 'import sys,json,fitz\nwith fitz.open(stream=sys.stdin.buffer.read(),filetype="pdf") as d: print(json.dumps([p.get_text() for p in d]))'],
    { input: bytes, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120000 });
  if (result.error || result.status !== 0) throw new Error('REVIEWED_PAGE_EXTRACTION_FAILED: local Python and PyMuPDF required');
  return z.array(z.string()).min(1).max(500).parse(JSON.parse(result.stdout));
}

/** Reconstruct offsets from parsed pages; sidecar offsets never define page identity. */
export function validateRowChunks(pages: string[], selection: number[], rawUnits: unknown, chunks: Array<{
  text: string; word_start: number; word_end_exclusive: number;
  source_spans: Array<{ derivative_page: number; original_page: number; word_start: number; word_end_exclusive: number }>;
}>, version: 'source_line_rows_v1' | 'source_record_rows_v1'): void {
  const pageWords = pages.map(wordsOf);
  const words = pageWords.flat();
  const pageStarts: number[] = [];
  let total = 0;
  for (const ws of pageWords) { pageStarts.push(total); total += ws.length; }
  const record = version === 'source_record_rows_v1' ? z.object({ line_units: z.array(unit).min(1), multi_line_records: z.array(range), logical_continuations: z.array(range), group_context: z.array(range.extend({ title: z.string() })) }).parse(rawUnits) : null;
  const units = record?.line_units ?? z.array(unit).min(1).parse(rawUnits);
  let position = 0;
  for (const u of units) {
    const dp = u.derivative_page - 1;
    if (u.word_start !== position || u.word_end_exclusive <= position || u.word_end_exclusive > words.length
      || selection[dp] !== u.original_page || u.word_start < pageStarts[dp]
      || u.word_end_exclusive > pageStarts[dp] + pageWords[dp].length
      || digest(words.slice(position, u.word_end_exclusive).join(' ')) !== u.sha256) throw new Error('REVIEWED_ROW_UNIT_MISMATCH');
    position = u.word_end_exclusive;
  }
  if (position !== words.length) throw new Error('REVIEWED_ROW_UNIT_COVERAGE');
  // For native line packing, independently derive all nonempty PDF line boundaries.
  if (!record) {
    const ends: number[] = []; let n = 0;
    for (const page of pages) for (const line of page.split(/\r?\n/)) {
      const ws = wordsOf(line); if (ws.length) { n += ws.length; ends.push(n); }
    }
    if (JSON.stringify(ends) !== JSON.stringify(units.map(u => u.word_end_exclusive))) throw new Error('REVIEWED_SOURCE_LINE_BOUNDARIES');
  }
  const protectedRanges = [...units, ...(record?.multi_line_records ?? []), ...(record?.logical_continuations ?? [])];
  const atoms: Array<[number, number]> = [];
  for (const r of protectedRanges.sort((a, b) => a.word_start - b.word_start)) {
    if (r.word_start < 0 || r.word_end_exclusive <= r.word_start || r.word_end_exclusive > words.length) throw new Error('REVIEWED_RECORD_RANGE');
    const previous = atoms.at(-1);
    if (previous && r.word_start < previous[1]) previous[1] = Math.max(previous[1], r.word_end_exclusive);
    else atoms.push([r.word_start, r.word_end_exclusive]);
  }
  for (const g of record?.group_context ?? []) {
    if (g.word_end_exclusive <= g.word_start || g.word_end_exclusive > words.length
      || words.slice(g.word_start, g.word_start + wordsOf(g.title).length).join(' ') !== wordsOf(g.title).join(' ')) throw new Error('REVIEWED_GROUP_CONTEXT');
  }
  const expected: Array<[number, number]> = [];
  let start = 0, end = 0;
  for (const [a, b] of atoms) {
    if (a !== end || b - a > 400) throw new Error('REVIEWED_ATOMIC_RECORD_BUDGET');
    if (end > start && b - start > 400) { expected.push([start, end]); start = end; }
    end = b;
  }
  if (end > start) expected.push([start, end]);
  if (chunks.length !== expected.length || chunks.length > 500) throw new Error('REVIEWED_ROW_CHUNK_COUNT');
  chunks.forEach((c, i) => {
    const [a, b] = expected[i];
    const spans = pageWords.flatMap((ws, dp) => {
      const left = Math.max(a, pageStarts[dp]), right = Math.min(b, pageStarts[dp] + ws.length);
      return left < right ? [{ derivative_page: dp + 1, original_page: selection[dp], word_start: left - pageStarts[dp], word_end_exclusive: right - pageStarts[dp] }] : [];
    });
    if (c.word_start !== a || c.word_end_exclusive !== b || c.text !== words.slice(a, b).join(' ')
      || c.text.length > MAX_WHOLE_SOURCE_ROWS_CHARS || JSON.stringify(c.source_spans) !== JSON.stringify(spans)) throw new Error('REVIEWED_ROW_CHUNK_MISMATCH');
  });
}

// A version label supplied in JSON is not proof that source validation ran.
const validatedPreparations = new WeakMap<object, string>();
export function sealReviewedRows<T extends object>(prepared: T): T {
  validatedPreparations.set(prepared, digest(JSON.stringify(prepared)));
  return prepared;
}
export function hasValidatedReviewedRows(prepared: object): boolean {
  return validatedPreparations.get(prepared) === digest(JSON.stringify(prepared));
}
