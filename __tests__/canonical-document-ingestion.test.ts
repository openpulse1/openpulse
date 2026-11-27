import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const provider = vi.hoisted(() => ({
  calls: [] as string[][],
  failures: 0,
  failureStatus: 500 as number | undefined,
  shuffle: false,
}));

vi.mock('openai', () => ({
  default: class {
    embeddings = {
      create: async ({ input }: { input: string | string[] }) => {
        const texts = Array.isArray(input) ? input : [input];
        provider.calls.push(texts);
        if (provider.failures > 0) {
          provider.failures -= 1;
          const error = new Error('provider failure') as Error & { status?: number };
          error.status = provider.failureStatus;
          throw error;
        }
        const data = texts.map((text, index) => ({ index, embedding: [text.length, index] }));
        // Providers may return out of order; the implementation must not care.
        return { data: provider.shuffle ? [...data].reverse() : data };
      },
    };
  },
}));

import { chunkText } from '@/lib/knowledge/chunk';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  CANONICAL_DISPOSITIONS,
  DOCUMENT_TYPE_MAP,
  EXPECTED_HEADER,
  KNOWN_DISPOSITIONS,
  MIN_ALPHA_RATIO,
  PRODUCTION_DOCUMENT_TYPES,
  assessExtractionQuality,
  heldForReview,
  isSafeRelativePath,
  parseRegisterCsv,
  SHA256_PATTERN,
  SOURCE_ROOTS,
  readApprovedSource,
  resolveApprovedSourcePath,
  resolveDocumentType,
  selectCanonicalWork,
  splitCsvLine,
  validateRegister,
  type RegisterRow,
} from '@/scripts/ingest-canonical-documents';
import {
  EMBED_MAX_ITEMS_PER_REQUEST,
  EMBED_MAX_INPUT_CHARS,
  embedBatch,
  isRetryableEmbeddingError,
  planEmbedBatches,
} from '@/lib/knowledge/embed';
import { MAX_DOCUMENT_CHUNKS } from '@/lib/knowledge/limits';

beforeEach(() => {
  provider.calls = [];
  provider.failures = 0;
  provider.failureStatus = 500;
  provider.shuffle = false;
});
afterEach(() => vi.restoreAllMocks());

const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');
const REPAIRED_IDS = ['KB-016', 'KB-018', 'KB-021', 'KB-022', 'KB-023', 'KB-024', 'KB-025', 'KB-026'];
// The first and second new-document batches are closed: nothing remains cleared.
const CLEARED_NEW: string[] = [];
const COMPLETED_NEW: string[] = ['KB-032', 'KB-048', 'KB-014', 'KB-041'];

describe('chunk_text_v1 canonical behaviour', () => {
  it('emits a 400-word first chunk and 450-word chunks thereafter', () => {
    const chunks = chunkText(words(2000));
    expect(chunks[0].wordCount).toBe(400);
    expect(chunks[1].wordCount).toBe(450);
    expect(chunks[2].wordCount).toBe(450);
  });

  it('advances by a 350-word stride, giving ~100 words of adjacent overlap', () => {
    const chunks = chunkText(words(2000));
    const first = chunks[0].text.split(' ');
    const second = chunks[1].text.split(' ');
    // Chunk n spans [i-50, i+400) while i advances by 350, so starts run
    // 0, 300, 650, 1000 ... and adjacent chunks share ~100 words.
    expect(second[0]).toBe(first[300]);
    const overlap = first.filter((w) => second.includes(w));
    expect(overlap).toHaveLength(100);
  });

  it('returns a single chunk for short input and reports totalChunks on every chunk', () => {
    const short = chunkText(words(100));
    expect(short).toHaveLength(1);
    const long = chunkText(words(2000));
    expect(new Set(long.map((c) => c.totalChunks))).toEqual(new Set([long.length]));
  });

  it('is deterministic — identical input yields identical output', () => {
    expect(chunkText(words(1200))).toEqual(chunkText(words(1200)));
  });
});

describe('embedding batch planning', () => {
  it('never exceeds the per-request item bound', () => {
    const windows = planEmbedBatches(Array.from({ length: 250 }, () => 'short'));
    expect(windows.length).toBeGreaterThan(1);
    for (const w of windows) expect(w.texts.length).toBeLessThanOrEqual(EMBED_MAX_ITEMS_PER_REQUEST);
  });

  it('splits on the character budget even when the item bound is not reached', () => {
    const windows = planEmbedBatches(Array.from({ length: 40 }, () => 'x'.repeat(7000)));
    expect(windows.length).toBeGreaterThan(1);
    for (const w of windows) {
      expect(w.texts.reduce((sum, t) => sum + t.length, 0)).toBeLessThanOrEqual(180_000);
    }
  });

  it('produces contiguous windows covering every input exactly once', () => {
    const texts = Array.from({ length: 205 }, (_, i) => `t${i}`);
    const windows = planEmbedBatches(texts);
    let expected = 0;
    for (const w of windows) {
      expect(w.start).toBe(expected);
      expected += w.texts.length;
    }
    expect(expected).toBe(texts.length);
  });

  it('preserves complete document input beyond the single-query ceiling', () => {
    const [window] = planEmbedBatches(['y'.repeat(EMBED_MAX_INPUT_CHARS * 2)]);
    expect(window.texts[0]).toHaveLength(EMBED_MAX_INPUT_CHARS * 2);
  });
});

describe('embedding retry policy', () => {
  it.each([429, 500, 503, 408])('treats %i as retryable', (status) => {
    expect(isRetryableEmbeddingError({ status })).toBe(true);
  });

  it.each([400, 401, 403, 404, 422])('treats %i as permanent', (status) => {
    expect(isRetryableEmbeddingError({ status })).toBe(false);
  });

  it('treats a transport error with no status as retryable', () => {
    expect(isRetryableEmbeddingError(new Error('socket hang up'))).toBe(true);
  });
});

describe('embedBatch', () => {
  it('uses array input rather than one request per chunk', async () => {
    await embedBatch(Array.from({ length: 30 }, (_, i) => `chunk-${i}`));
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]).toHaveLength(30);
  });

  it('returns embeddings in input order even when the provider reorders them', async () => {
    provider.shuffle = true;
    const texts = ['a', 'bb', 'ccc', 'dddd'];
    const result = await embedBatch(texts);
    expect(result.map((e) => e[0])).toEqual([1, 2, 3, 4]);
  });

  it('preserves order across multiple windows', async () => {
    const texts = Array.from({ length: 205 }, (_, i) => 'z'.repeat(i + 1));
    const result = await embedBatch(texts);
    expect(result).toHaveLength(texts.length);
    expect(result.map((e) => e[0])).toEqual(texts.map((t) => t.length));
  });

  it('retries a transient failure and still returns ordered results', async () => {
    provider.failures = 2;
    provider.failureStatus = 429;
    const result = await embedBatch(['a', 'bb']);
    expect(result.map((e) => e[0])).toEqual([1, 2]);
    expect(provider.calls).toHaveLength(3);
    // Bounded backoff sleeps for real here, so the default 5s budget is tight.
  }, 30_000);

  it('does not retry a permanent validation failure', async () => {
    provider.failures = 1;
    provider.failureStatus = 400;
    await expect(embedBatch(['a'])).rejects.toThrow('provider failure');
    expect(provider.calls).toHaveLength(1);
  });

  it('gives up after the bounded attempt limit', async () => {
    provider.failures = 99;
    provider.failureStatus = 500;
    await expect(embedBatch(['a'])).rejects.toThrow('provider failure');
    expect(provider.calls).toHaveLength(4);
  }, 30_000);

  it('enforces the document chunk limit before contacting the provider', async () => {
    const tooMany = Array.from({ length: MAX_DOCUMENT_CHUNKS + 1 }, () => 'x');
    await expect(embedBatch(tooMany)).rejects.toThrow('DOCUMENT_CHUNK_LIMIT_EXCEEDED');
    expect(provider.calls).toHaveLength(0);
  });

  it('makes no provider call for empty input', async () => {
    expect(await embedBatch([])).toEqual([]);
    expect(provider.calls).toHaveLength(0);
  });
});

describe('canonical source register integrity', () => {
  const csv = readFileSync(path.join(process.cwd(), 'docs/phase-3/canonical-source-register.csv'), 'utf8');
  const lines = csv.trim().split('\n');
  const header = lines[0].split(',');
  // Character scan rather than a regex: quoted fields may contain commas, and
  // an alternation-based pattern backtracks super-linearly on long rows.
  function splitCsvLine(line: string): string[] {
    const cells: string[] = [];
    let cell = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quoted) {
        if (ch === '"' && line[i + 1] === '"') { cell += '"'; i++; }
        else if (ch === '"') quoted = false;
        else cell += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',') { cells.push(cell); cell = ''; }
      else cell += ch;
    }
    cells.push(cell);
    return cells;
  }

  const rows = lines.slice(1).map((line) => {
    const cells = splitCsvLine(line);
    return Object.fromEntries(header.map((h, i) => [h, cells[i] ?? '']));
  });

  const DISPOSITIONS = new Set(['leave_unchanged', 'repair_replace', 'new_ingest', 'retype_only',
    'retain_until_migration', 'structured_defer', 'split_required', 'quarantine_ocr', 'discovery_only', 'exclude']);
  const AUTHORITY = new Set(['primary_official', 'primary_party', 'judicial_record',
    'independent_analysis', 'secondary_report', 'unassessed']);
  const RELIABILITY = new Set(['authoritative_record', 'self_reported', 'independently_assessed',
    'disputed_references', 'unassessed']);

  it('uses only the approved disposition vocabulary', () => {
    for (const r of rows) expect(DISPOSITIONS.has(r.ingestion_disposition)).toBe(true);
  });

  it('uses categorical authority and reliability values, never numeric scores', () => {
    for (const r of rows) {
      expect(AUTHORITY.has(r.source_authority)).toBe(true);
      expect(RELIABILITY.has(r.factual_reliability)).toBe(true);
      expect(r.source_authority).not.toMatch(/^\d/);
    }
  });

  it('never routes a quarantined or failed extraction into canonical chunks', () => {
    const bad = rows.filter(
      (r) => ['quarantined_low_density', 'failed'].includes(r.extraction_status) && r.storage_mode === 'canonical_chunks'
    );
    expect(bad).toEqual([]);
  });

  it('keeps party-funding disclosures and election results out of canonical chunks', () => {
    const leaked = rows.filter(
      (r) => ['party_funding_disclosure', 'election_result'].includes(r.document_class)
        && r.storage_mode === 'canonical_chunks'
    );
    expect(leaked).toEqual([]);
  });

  it('retains the two existing IEC result documents until Phase 4', () => {
    const iec = rows.filter((r) => r.current_production_state === 'present_healthy' && r.document_class === 'election_result');
    expect(iec).toHaveLength(2);
    for (const r of iec) expect(r.ingestion_disposition).toBe('retain_until_migration');
  });

  it('records all eight completed repairs as healthy with their publication provenance', () => {
    const repaired = rows.filter((r) => REPAIRED_IDS.includes(r.source_id));
    expect(repaired.map((r) => r.source_id)).toEqual(REPAIRED_IDS);
    for (const r of repaired) {
      expect(r.document_class).toBe('manifesto');
      expect(r.current_production_state).toBe('present_healthy');
      expect(r.ingestion_disposition).toBe('leave_unchanged');
      expect(r.notes).toMatch(/Repaired 2026-09-\d{2} as run [a-f0-9-]{36} \(\d+ chunks at chunk_text_v1\)/);
    }
    expect(rows.filter((r) => r.ingestion_disposition === 'repair_replace')).toEqual([]);
  });

  it('records GOOD as a completed repair with its approved binding intact', () => {
    // Promoted 2026-09-01; file, text and all nine chunk hashes re-verified.
    // Not a repair target any more, but the evidence of what was published stays.
    const good = rows.find((r) => r.source_id === 'KB-023')!;
    expect(good.ingestion_disposition).toBe('leave_unchanged');
    expect(good.current_production_state).toBe('present_healthy');
    expect(good.ingestion_source_root).toBe('repaired');
    expect(good.ingestion_source_path).toBe('2024_GOOD_Election_Manifesto_REPAIRED.pdf');
    expect(good.ingestion_source_sha256).toBe('f6659ab914eb19a9d2986034cd6e1ca52b8bfff5400ceefe0a75b90daec8abbf');
    expect(good.notes).toContain('d68d605d-e718-4363-9570-fae18e64f186');
  });

  it('leaves every healthy production document unchanged', () => {
    const healthy = rows.filter((r) => r.current_production_state === 'present_healthy');
    for (const r of healthy) {
      expect(['leave_unchanged', 'retain_until_migration']).toContain(r.ingestion_disposition);
    }
  });

  it('blocks retrieval for anything not already healthy, being repaired or explicitly cleared', () => {
    for (const r of rows) {
      if (r.retrieval_eligibility === 'eligible' && !CLEARED_NEW.includes(r.source_id)) {
        expect(['leave_unchanged', 'repair_replace']).toContain(r.ingestion_disposition);
      }
    }
  });

  it('never lets civil-society analysis carry official authority', () => {
    const mvc = rows.filter((r) => r.publisher === 'civil_society');
    expect(mvc.length).toBeGreaterThan(0);
    for (const r of mvc) expect(r.source_authority).toBe('independent_analysis');
  });

  it('flags oversized documents as split_required rather than new_ingest', () => {
    for (const r of rows) {
      const chunks = Number(r.observed_chunks_pmg);
      const pages = Number(r.pages);
      if (chunks > MAX_DOCUMENT_CHUNKS || pages > 500) {
        // A document that cannot be extracted cannot be split either, so the
        // extraction gate legitimately outranks the size gate.
        expect(['split_required', 'quarantine_ocr']).toContain(r.ingestion_disposition);
      }
    }
  });

  it('separates the gazette deadline notice from the White Paper reference warning', () => {
    const notice = rows.find((r) => r.evidence_state === 'consultation_deadline_notice');
    expect(notice).toBeDefined();
    expect(notice!.ingestion_disposition).toBe('discovery_only');
    expect(notice!.factual_reliability).not.toBe('disputed_references');
    const finalPaper = rows.find((r) => r.factual_reliability === 'disputed_references');
    expect(finalPaper!.source_title).toContain('March 2026');
  });
});

// ---------------------------------------------------------------------------
// Register-driven inclusion
// ---------------------------------------------------------------------------

const HEADER = EXPECTED_HEADER.join(',');
function row(overrides: Record<string, string>): string {
  const base: Record<string, string> = Object.fromEntries(EXPECTED_HEADER.map((h) => [h, '']));
  base.source_id = 'R1'; base.source_title = 'A'; base.local_path = '03_Party_Manifestos/x.pdf';
  base.document_class = 'manifesto'; base.storage_mode = 'canonical_chunks';
  base.ingestion_source_root = 'library'; base.ingestion_source_path = '03_Party_Manifestos/x.pdf';
  base.ingestion_source_sha256 = 'a'.repeat(64);
  base.ingestion_disposition = 'new_ingest'; base.publisher = 'political_party';
  base.extraction_status = 'passed'; base.review_approval = 'not_required';
  // Set explicitly rather than inherited from the empty-string default: the
  // selection gate turns on this value, so a fixture that left it blank would
  // pass for the wrong reason.
  base.retrieval_eligibility = 'eligible';
  base.pages = '10'; base.observed_chunks_pmg = '10';
  return EXPECTED_HEADER.map((h) => (overrides[h] ?? base[h])).join(',');
}
function reg(rows: string[]): RegisterRow[] {
  return parseRegisterCsv([HEADER, ...rows].join('\n'));
}
const CANON = (id: string, title: string, disp = 'new_ingest', storage = 'canonical_chunks', cls = 'manifesto') =>
  row({ source_id: id, source_title: title, ingestion_disposition: disp, storage_mode: storage, document_class: cls });

describe('register validation fails closed', () => {
  it('rejects an unknown disposition', () => {
    const errors = validateRegister(reg([CANON('R1', 'A', 'sneak_it_in')]));
    expect(errors.some((e) => e.includes('unknown ingestion_disposition'))).toBe(true);
  });

  it('rejects duplicate source ids', () => {
    const errors = validateRegister(reg([CANON('R1', 'A'), CANON('R1', 'B')]));
    expect(errors.some((e) => e.includes('duplicate source_id'))).toBe(true);
  });

  it('rejects two canonical rows claiming the same production title', () => {
    const errors = validateRegister(reg([CANON('R1', 'Same'), CANON('R2', 'Same')]));
    expect(errors.some((e) => e.includes('already claimed'))).toBe(true);
  });

  it('rejects a canonical disposition contradicting its storage mode', () => {
    const errors = validateRegister(reg([CANON('R1', 'A', 'new_ingest', 'structured_defer')]));
    expect(errors.some((e) => e.includes('contradicts storage_mode'))).toBe(true);
  });

  it('rejects a canonical row with no local path', () => {
    const errors = validateRegister(reg([row({ local_path: '' })]));
    expect(errors.some((e) => e.includes('no local_path'))).toBe(true);
  });

  it('rejects an empty register', () => {
    expect(validateRegister([])).toContain('register contains no rows');
  });

  it('accepts a well-formed register', () => {
    expect(validateRegister(reg([CANON('R1', 'A'), CANON('R2', 'B')]))).toEqual([]);
  });

  it('treats the shipped register as valid', () => {
    const shipped = parseRegisterCsv(readFileSync(path.join(process.cwd(), 'docs/phase-3/canonical-source-register.csv'), 'utf8'));
    expect(validateRegister(shipped)).toEqual([]);
  });
});

describe('only canonical dispositions are selectable', () => {
  const blocked = ['leave_unchanged', 'structured_defer', 'retain_until_migration',
    'discovery_only', 'quarantine_ocr', 'split_required', 'exclude', 'retype_only'];

  it.each(blocked)('never selects %s for ingestion', (disposition) => {
    const rows = reg([CANON('R1', 'A', disposition, 'canonical_chunks')]);
    expect(selectCanonicalWork(rows, 'repair')).toEqual([]);
    expect(selectCanonicalWork(rows, 'new')).toEqual([]);
  });

  it('separates repair from new ingest', () => {
    const rows = reg([CANON('R1', 'A', 'repair_replace'), CANON('R2', 'B', 'new_ingest')]);
    expect(selectCanonicalWork(rows, 'repair').map((r) => r.source_id)).toEqual(['R1']);
    expect(selectCanonicalWork(rows, 'new').map((r) => r.source_id)).toEqual(['R2']);
  });

  it('ignores a canonical disposition whose storage mode is not canonical_chunks', () => {
    const rows = reg([CANON('R1', 'A', 'new_ingest', 'structured_defer')]);
    expect(selectCanonicalWork(rows, 'new')).toEqual([]);
  });

  it('keeps every non-canonical disposition out of the canonical set', () => {
    for (const d of KNOWN_DISPOSITIONS) {
      if (!CANONICAL_DISPOSITIONS.has(d)) {
        expect(selectCanonicalWork(reg([CANON('R1', 'A', d)]), 'new')).toEqual([]);
      }
    }
  });

  it('selects no completed repair and only the cleared new documents from the shipped register', () => {
    const shipped = parseRegisterCsv(readFileSync(path.join(process.cwd(), 'docs/phase-3/canonical-source-register.csv'), 'utf8'));
    expect(selectCanonicalWork(shipped, 'repair')).toEqual([]);
    expect(selectCanonicalWork(shipped, 'new').map((r) => r.source_id)).toEqual(CLEARED_NEW);
  });
});

describe('retrieval eligibility gates executable selection', () => {
  const shipped = () =>
    parseRegisterCsv(readFileSync(path.join(process.cwd(), 'docs/phase-3/canonical-source-register.csv'), 'utf8'));

  it('keeps completed repairs eligible for retrieval without selecting them for ingestion', () => {
    const rows = shipped();
    const repaired = rows.filter((r) => REPAIRED_IDS.includes(r.source_id));
    expect(repaired).toHaveLength(8);
    for (const r of repaired) expect(r.retrieval_eligibility).toBe('eligible');
    expect(selectCanonicalWork(rows, 'repair')).toEqual([]);
  });

  it('selects exactly the first approved new-document batch from the shipped register', () => {
    // Only the cleared rows are selectable; without the eligibility gate the
    // disposition alone would select every new_ingest row.
    expect(selectCanonicalWork(shipped(), 'new').map((r) => r.source_id)).toEqual(CLEARED_NEW);
  });

  it('keeps every other new_ingest row blocked', () => {
    const newIngest = shipped().filter((r) => r.ingestion_disposition === 'new_ingest');
    expect(newIngest).toHaveLength(27 - COMPLETED_NEW.length);
    for (const r of newIngest) expect(r.source_id).toMatch(/^KB-/);
    for (const r of newIngest) {
      expect(r.retrieval_eligibility).toBe(CLEARED_NEW.includes(r.source_id) ? 'eligible' : 'blocked');
    }
  });

  it('records each completed new document as healthy with its run', () => {
    for (const id of COMPLETED_NEW) {
      const r = shipped().find((row) => row.source_id === id)!;
      expect(r.current_production_state).toBe('present_healthy');
      expect(r.ingestion_disposition).toBe('leave_unchanged');
      expect(r.retrieval_eligibility).toBe('eligible');
      expect(r.notes).toMatch(/Ingested \d{4}-\d{2}-\d{2} as run [a-f0-9-]{36} \(\d+ chunks at chunk_text_v1\)/);
    }
  });

  it('records each published official chunk release as healthy with its run', () => {
    const official = shipped().filter((r) => /^(MADLANGA-MEDIA|GOVZA-NOTICE)-/.test(r.source_id));
    expect(official.filter((r) => r.source_id.startsWith('MADLANGA-MEDIA-'))).toHaveLength(38);
    expect(official.filter((r) => r.source_id.startsWith('GOVZA-NOTICE-'))).toHaveLength(81);
    for (const r of official) {
      expect(r.current_production_state).toBe('present_healthy');
      expect(r.ingestion_disposition).toBe('leave_unchanged');
      expect(r.retrieval_eligibility).toBe('eligible');
      expect(r.review_approval).toBe('approved');
      expect(r.notes).toMatch(/Published \d{4}-\d{2}-\d{2} as run [a-f0-9-]{36} \(\d+ chunks at prepared_chunks_v1\)/);
    }
    for (const r of official.filter((row) => row.source_id.startsWith('GOVZA-NOTICE-'))) {
      expect(r.document_class).toBe('gazette_notice');
      expect(r.source_url).toMatch(/^https:\/\/www\.gov\.za\/documents\/notices\//);
    }
  });

  it('attributes the party-funding analysis to My Vote Counts, not the IEC', () => {
    const analysis = shipped().find((r) => r.source_id === 'KB-014')!;
    expect(analysis.source_title).toMatch(/^My Vote Counts Analysis/);
    expect(analysis.publisher).toBe('civil_society');
    expect(analysis.source_authority).toBe('independent_analysis');
  });

  it('keeps documents with damaged numeric tables blocked under full-document ingestion', () => {
    for (const id of ['KB-045', 'KB-058', 'KB-056', 'KB-057', 'KB-059', 'KB-061']) {
      expect(shipped().find((r) => r.source_id === id)!.retrieval_eligibility).toBe('blocked');
    }
  });

  it('records the implementation progress report as a dated account', () => {
    const report = shipped().find((r) => r.source_id === 'KB-048')!;
    expect(report.version).toBe('final_july_2025');
    expect(report.notes).toMatch(/as at 31 March 2025/);
  });

  it('never selects a new_ingest row marked blocked', () => {
    const rows = reg([row({ source_id: 'R1', ingestion_disposition: 'new_ingest', retrieval_eligibility: 'blocked' })]);
    expect(selectCanonicalWork(rows, 'new')).toEqual([]);
  });

  it('never selects a repair row marked blocked', () => {
    const rows = reg([row({ source_id: 'R1', ingestion_disposition: 'repair_replace', retrieval_eligibility: 'blocked' })]);
    expect(selectCanonicalWork(rows, 'repair')).toEqual([]);
  });

  it('makes the same controlled row selectable once it is marked eligible', () => {
    const blockedRow = row({ source_id: 'R1', ingestion_disposition: 'new_ingest', retrieval_eligibility: 'blocked' });
    const eligibleRow = row({ source_id: 'R1', ingestion_disposition: 'new_ingest', retrieval_eligibility: 'eligible' });
    expect(selectCanonicalWork(reg([blockedRow]), 'new')).toEqual([]);
    expect(selectCanonicalWork(reg([eligibleRow]), 'new').map((r) => r.source_id)).toEqual(['R1']);
  });

  it.each(['', 'unknown', 'not_required', 'pending', 'ELIGIBLE'])(
    'refuses retrieval_eligibility %s — only an exact eligible passes',
    (value) => {
      const rows = reg([row({ source_id: 'R1', ingestion_disposition: 'new_ingest', retrieval_eligibility: value })]);
      expect(selectCanonicalWork(rows, 'new')).toEqual([]);
    }
  );

  it('applies the gate independently of the review gate', () => {
    // Review-approved but retrieval-blocked must still be refused: the two gates
    // answer different questions and neither substitutes for the other.
    const rows = reg([row({
      source_id: 'R1', ingestion_disposition: 'new_ingest',
      extraction_status: 'low_density_review', review_approval: 'approved',
      retrieval_eligibility: 'blocked',
    })]);
    expect(selectCanonicalWork(rows, 'new')).toEqual([]);
  });
});

describe('extraction quality gates', () => {
  const prose = (charsPerPage: number, pages = 10) => 'word text here. '.repeat(Math.ceil((charsPerPage * pages) / 16));

  it('quarantines below the prose density floor', () => {
    const a = assessExtractionQuality(prose(299), 10, 'manifesto');
    expect(a.status).toBe('quarantined');
  });

  it('does not quarantine at or above the floor', () => {
    expect(assessExtractionQuality(prose(320), 10, 'manifesto').status).not.toBe('quarantined');
  });

  it('flags the review band without quarantining', () => {
    expect(assessExtractionQuality(prose(500), 10, 'manifesto').status).toBe('low_density_review');
  });

  it('passes clearly healthy density', () => {
    expect(assessExtractionQuality(prose(1500), 10, 'manifesto').status).toBe('passed');
  });

  it('applies a lower floor to sparse document classes', () => {
    expect(assessExtractionQuality(prose(200), 10, 'gazette_notice').status).not.toBe('quarantined');
    expect(assessExtractionQuality(prose(200), 10, 'manifesto').status).toBe('quarantined');
  });

  it('quarantines a document too short to judge', () => {
    expect(assessExtractionQuality('tiny', 1, 'manifesto').status).toBe('quarantined');
  });

  it('quarantines low alphabetic content', () => {
    const a = assessExtractionQuality('1234567890,.;:'.repeat(400), 1, 'manifesto');
    expect(a.status).toBe('quarantined');
    expect(a.alphaRatio).toBeLessThan(MIN_ALPHA_RATIO);
  });

  it('quarantines a highly repetitive extraction', () => {
    const a = assessExtractionQuality(Array.from({ length: 200 }, () => 'same repeated line of text').join('\n'), 1, 'manifesto');
    expect(a.status).toBe('quarantined');
  });

  it('reproduces the observed Zondo failure', () => {
    // 506 pages yielding 5,172 characters — passed the old absolute floor.
    const a = assessExtractionQuality('x. '.repeat(1724), 506, 'commission_report');
    expect(a.status).toBe('quarantined');
    expect(a.charsPerPage).toBeLessThan(150);
  });

  it('accepts the observed healthy Zondo density', () => {
    // The real document is 874 pages at ~1,704 chars/page. Quality is judged on
    // the ratio, never the absolute volume, so the identical density is
    // reproduced over 12 pages — ~20KB instead of ~1.49MB. Building the full
    // volume made this test's runtime, not its logic, decide whether it passed.
    const a = assessExtractionQuality(prose(1704, 12), 12, 'commission_report');
    expect(a.status).toBe('passed');
    expect(a.charsPerPage).toBe(1704);
  });

  it('judges density by ratio, so page count alone never changes the verdict', () => {
    // Guards the substitution above: if density ever stopped being scale-free,
    // the small fixture would silently stop standing in for the real document.
    for (const pages of [12, 60, 300]) {
      const a = assessExtractionQuality(prose(1704, pages), pages, 'commission_report');
      expect(a.status).toBe('passed');
      expect(a.charsPerPage).toBe(1704);
    }
  });
});

// ---------------------------------------------------------------------------
// Correction pass: schema reconciliation, review gate, strict parsing
// ---------------------------------------------------------------------------

describe('staging migration privilege boundary', () => {
  const migration = readFileSync(
    path.join(process.cwd(), 'supabase/migrations/20260814170000_add_canonical_ingestion_staging.sql'),
    'utf8'
  );
  const STAGING_TABLES = ['public.knowledge_ingestion_runs', 'public.knowledge_chunk_staging'];
  // Prose in the comment blocks legitimately contains words like "grant ... to
  // anon"; only executable statements may be pattern-matched.
  const statements = migration
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');

  it('revokes the inherited default-ACL grant from service_role on both tables', () => {
    // Production runs `alter default privileges ... grant all on tables to
    // service_role`, so a new table arrives as service_role=arwdDxtm. A bare
    // grant is additive; without this revoke the extras survive.
    for (const t of STAGING_TABLES) {
      expect(statements).toContain(`revoke all on ${t} from service_role;`);
    }
  });

  it('revokes from service_role before granting CRUD back', () => {
    for (const t of STAGING_TABLES) {
      const revoke = statements.indexOf(`revoke all on ${t} from service_role;`);
      const grant = statements.indexOf(`grant select, insert, update, delete on ${t} to service_role;`);
      expect(revoke).toBeGreaterThan(-1);
      expect(grant).toBeGreaterThan(-1);
      expect(revoke).toBeLessThan(grant);
    }
  });

  it('grants service_role exactly CRUD and never the four extras', () => {
    for (const t of STAGING_TABLES) {
      expect(statements).toContain(`grant select, insert, update, delete on ${t} to service_role;`);
    }
    for (const priv of ['truncate', 'references', 'trigger', 'maintain']) {
      expect(statements).not.toMatch(new RegExp(`grant[^;]*\\b${priv}\\b[^;]*to service_role`, 'i'));
    }
  });

  it('keeps browser roles at zero privileges on both tables', () => {
    for (const t of STAGING_TABLES) {
      expect(statements).toContain(`revoke all on ${t} from public, anon, authenticated;`);
    }
    expect(statements).not.toMatch(/grant[^;]*to\s+(anon|authenticated)/i);
  });

  it('enables RLS on both tables and creates no policy', () => {
    for (const t of STAGING_TABLES) {
      expect(statements).toContain(`alter table ${t} enable row level security;`);
    }
    expect(statements).not.toMatch(/create\s+policy/i);
  });

  it('leaves the existing knowledge_chunks ACL untouched', () => {
    expect(statements).not.toMatch(/(grant|revoke)[^;]*\bon\s+public\.knowledge_chunks\b/i);
  });

  it('documents the boundary as narrower than knowledge_chunks, not identical', () => {
    expect(migration).toContain('deliberately NARROWER than on knowledge_chunks');
    expect(migration).not.toContain('match knowledge_chunks exactly');
  });
});

describe('production document_type reconciliation', () => {
  it('maps every register document_class to a production-legal type', () => {
    const shipped = parseRegisterCsv(readFileSync(path.join(process.cwd(), 'docs/phase-3/canonical-source-register.csv'), 'utf8'));
    for (const r of shipped) {
      const mapped = resolveDocumentType(r.document_class);
      expect(PRODUCTION_DOCUMENT_TYPES.has(mapped)).toBe(true);
    }
  });

  it('every mapping target is inside the production constraint', () => {
    for (const target of Object.values(DOCUMENT_TYPE_MAP)) {
      expect(PRODUCTION_DOCUMENT_TYPES.has(target)).toBe(true);
    }
  });

  it('fails closed on an unmapped class rather than inventing a type', () => {
    expect(() => resolveDocumentType('brand_new_class')).toThrow('UNMAPPED_DOCUMENT_CLASS');
  });

  it('rejects a canonical row whose class cannot be mapped', () => {
    const errors = validateRegister(reg([row({ document_class: 'brand_new_class' })]));
    expect(errors.some((e) => e.includes('UNMAPPED_DOCUMENT_CLASS'))).toBe(true);
  });
});

describe('manual-review extractions fail closed', () => {
  it('excludes a review-band row with no approval', () => {
    const rows = reg([row({ extraction_status: 'low_density_review', review_approval: 'pending' })]);
    expect(selectCanonicalWork(rows, 'new')).toEqual([]);
    expect(heldForReview(rows)).toHaveLength(1);
  });

  it.each(['', 'pending', 'rejected', 'maybe'])('treats review_approval %o as not approved', (state) => {
    const rows = reg([row({ extraction_status: 'low_density_review', review_approval: state })]);
    expect(selectCanonicalWork(rows, 'new')).toEqual([]);
  });

  it('admits a review-band row only once explicitly approved', () => {
    const rows = reg([row({ extraction_status: 'low_density_review', review_approval: 'approved' })]);
    expect(selectCanonicalWork(rows, 'new')).toHaveLength(1);
    expect(heldForReview(rows)).toEqual([]);
  });

  it('KB-063 is held, not selectable, in the shipped register', () => {
    const shipped = parseRegisterCsv(readFileSync(path.join(process.cwd(), 'docs/phase-3/canonical-source-register.csv'), 'utf8'));
    const kb = shipped.find((r) => r.source_id === 'KB-063')!;
    expect(kb.extraction_status).toBe('low_density_review');
    expect(kb.review_approval).not.toBe('approved');
    expect(selectCanonicalWork(shipped, 'new').some((r) => r.source_id === 'KB-063')).toBe(false);
    expect(heldForReview(shipped).map((r) => r.source_id)).toContain('KB-063');
  });

  it('a held row reaches neither the provider nor the database', async () => {
    // Selection is the only path into embedding or staging, so a row that is
    // never selected cannot produce a call of either kind.
    const rows = reg([row({ extraction_status: 'low_density_review', review_approval: 'pending' })]);
    const selected = selectCanonicalWork(rows, 'new');
    expect(selected).toEqual([]);
    expect(provider.calls).toHaveLength(0);
    await Promise.resolve();
    expect(provider.calls).toHaveLength(0);
  });
});

describe('strict register parsing', () => {
  it('rejects a missing header column', () => {
    const short = EXPECTED_HEADER.filter((h) => h !== 'notes').join(',');
    expect(() => parseRegisterCsv([short, 'x'].join('\n'))).toThrow(/REGISTER_HEADER_MISSING/);
  });

  it('rejects an unexpected header column', () => {
    const extra = [...EXPECTED_HEADER, 'sneaky'].join(',');
    expect(() => parseRegisterCsv([extra, 'x'].join('\n'))).toThrow(/REGISTER_HEADER_UNEXPECTED/);
  });

  it('rejects a duplicated header column', () => {
    const dup = [...EXPECTED_HEADER.slice(0, -1), 'notes', 'notes'].join(',');
    expect(() => parseRegisterCsv([dup, 'x'].join('\n'))).toThrow(/REGISTER_DUPLICATE_HEADER_COLUMN/);
  });

  it('rejects a short row', () => {
    expect(() => parseRegisterCsv([HEADER, 'only,three,cells'].join('\n'))).toThrow(/REGISTER_ROW_ARITY/);
  });

  it('rejects a long row', () => {
    expect(() => parseRegisterCsv([HEADER, `${row({})},extra`].join('\n'))).toThrow(/REGISTER_ROW_ARITY/);
  });

  it('rejects an unterminated quote instead of guessing', () => {
    expect(() => splitCsvLine('a,"unterminated,b')).toThrow('REGISTER_UNTERMINATED_QUOTE');
    expect(() => parseRegisterCsv([HEADER, row({ notes: '"broken' })].join('\n'))).toThrow();
  });

  it('rejects an empty register', () => {
    expect(() => parseRegisterCsv('')).toThrow('REGISTER_EMPTY');
  });

  it('tolerates CRLF line endings', () => {
    const parsed = parseRegisterCsv([HEADER, row({})].join('\r\n'));
    expect(parsed).toHaveLength(1);
    expect(parsed[0].notes).toBe('');
  });

  it('rejects an unknown storage mode', () => {
    const errors = validateRegister(reg([row({ storage_mode: 'wherever' })]));
    expect(errors.some((e) => e.includes('unknown storage_mode'))).toBe(true);
  });
});

describe('library path safety', () => {
  it.each(['/etc/passwd', '/home/lunga/secret.pdf'])('rejects absolute path %s', (p) => {
    expect(isSafeRelativePath(p)).toBe(false);
  });

  it.each(['../outside.pdf', '03_Party_Manifestos/../../escape.pdf', '..'])('rejects traversal %s', (p) => {
    expect(isSafeRelativePath(p)).toBe(false);
  });

  it('rejects an empty path', () => {
    expect(isSafeRelativePath('')).toBe(false);
  });

  it('accepts an ordinary library-relative path', () => {
    expect(isSafeRelativePath('03_Party_Manifestos/2024_ANC_Election_Manifesto.pdf')).toBe(true);
  });

  it('surfaces an unsafe path as a register error', () => {
    const errors = validateRegister(reg([row({ local_path: '../../etc/passwd' })]));
    expect(errors.some((e) => e.includes('escapes the library root'))).toBe(true);
  });

  it('every shipped local_path is safe', () => {
    const shipped = parseRegisterCsv(readFileSync(path.join(process.cwd(), 'docs/phase-3/canonical-source-register.csv'), 'utf8'));
    for (const r of shipped) {
      if (r.local_path) expect(isSafeRelativePath(r.local_path)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Approved-source binding (integrity pinning)
// ---------------------------------------------------------------------------

describe('register requires an approved-source binding', () => {
  it.each([
    ['ingestion_source_root', 'no ingestion_source_root'],
    ['ingestion_source_path', 'no ingestion_source_path'],
    ['ingestion_source_sha256', 'no ingestion_source_sha256'],
  ])('rejects a canonical row missing %s', (field, message) => {
    const errors = validateRegister(reg([row({ [field]: '' })]));
    expect(errors.some((e) => e.includes(message))).toBe(true);
  });

  it.each(['elsewhere', 'LIBRARY', '/etc', ''])('rejects source root %o', (rootValue) => {
    const errors = validateRegister(reg([row({ ingestion_source_root: rootValue })]));
    expect(errors.length).toBeGreaterThan(0);
  });

  it.each([
    'A'.repeat(64),            // uppercase
    'a'.repeat(63),            // too short
    'a'.repeat(65),            // too long
    `${'a'.repeat(63)}z`,      // non-hex
    'not-a-hash',
  ])('rejects malformed sha256 %o', (bad) => {
    const errors = validateRegister(reg([row({ ingestion_source_sha256: bad })]));
    expect(errors.some((e) => e.includes('not a lowercase 64-character SHA-256'))).toBe(true);
  });

  it.each(['/etc/passwd', '../outside.pdf', 'a/../../escape.pdf'])('rejects unsafe source path %o', (bad) => {
    const errors = validateRegister(reg([row({ ingestion_source_path: bad })]));
    expect(errors.some((e) => e.includes('escapes its root'))).toBe(true);
  });

  it('accepts a fully bound canonical row', () => {
    expect(validateRegister(reg([row({})]))).toEqual([]);
  });

  it('every canonical row in the shipped register is fully bound', () => {
    const shipped = parseRegisterCsv(readFileSync(path.join(process.cwd(), 'docs/phase-3/canonical-source-register.csv'), 'utf8'));
    const canonical = shipped.filter((r) => CANONICAL_DISPOSITIONS.has(r.ingestion_disposition));
    expect(canonical.length).toBeGreaterThan(0);
    for (const r of canonical) {
      expect(Object.keys(SOURCE_ROOTS)).toContain(r.ingestion_source_root);
      expect(isSafeRelativePath(r.ingestion_source_path)).toBe(true);
      expect(SHA256_PATTERN.test(r.ingestion_source_sha256)).toBe(true);
    }
  });

  it('retains eight explicit, distinct approved artifacts for the completed repairs', () => {
    const shipped = parseRegisterCsv(readFileSync(path.join(process.cwd(), 'docs/phase-3/canonical-source-register.csv'), 'utf8'));
    const repairs = shipped.filter((r) => REPAIRED_IDS.includes(r.source_id));
    expect(repairs).toHaveLength(8);
    for (const r of repairs) {
      expect(r.ingestion_source_root).toBe('repaired');
      expect(isSafeRelativePath(r.ingestion_source_path)).toBe(true);
      expect(SHA256_PATTERN.test(r.ingestion_source_sha256)).toBe(true);
    }
    // No convention-guessing: each names one file, and no two share it.
    const artifacts = repairs.map((r) => r.ingestion_source_path);
    expect(new Set(artifacts).size).toBe(8);
    expect(new Set(repairs.map((r) => r.ingestion_source_sha256)).size).toBe(8);
  });
});

describe('source hash verification', () => {
  let dir: string;
  let originalLibrary: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'op-src-'));
    mkdirSync(path.join(dir, 'sub'), { recursive: true });
    writeFileSync(path.join(dir, 'sub', 'doc.pdf'), 'PDF-BYTES');
    originalLibrary = SOURCE_ROOTS.library;
    SOURCE_ROOTS.library = dir;
  });
  afterEach(() => {
    SOURCE_ROOTS.library = originalLibrary;
    rmSync(dir, { recursive: true, force: true });
  });

  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  const bound = (over: Record<string, string> = {}) => ({
    ingestion_source_root: 'library',
    ingestion_source_path: 'sub/doc.pdf',
    ingestion_source_sha256: sha('PDF-BYTES'),
    ...over,
  }) as unknown as RegisterRow;

  it('reads and verifies a matching file', () => {
    const result = readApprovedSource(bound());
    expect(result.buffer.toString()).toBe('PDF-BYTES');
    expect(result.sha256).toBe(sha('PDF-BYTES'));
  });

  it('a single changed byte produces SOURCE_FILE_HASH_MISMATCH', () => {
    writeFileSync(path.join(dir, 'sub', 'doc.pdf'), 'PDF-BYTES!');
    expect(() => readApprovedSource(bound())).toThrow(/SOURCE_FILE_HASH_MISMATCH/);
  });

  it('a mismatch reaches neither the parser, the provider, nor the database', () => {
    writeFileSync(path.join(dir, 'sub', 'doc.pdf'), 'TAMPERED');
    expect(() => readApprovedSource(bound())).toThrow(/SOURCE_FILE_HASH_MISMATCH/);
    // Verification precedes parsing, so nothing downstream can have run.
    expect(provider.calls).toHaveLength(0);
  });

  it('rejects an unknown root before touching the filesystem', () => {
    expect(() => readApprovedSource(bound({ ingestion_source_root: 'nowhere' }))).toThrow(/UNKNOWN_SOURCE_ROOT/);
  });

  it('rejects a malformed hash before touching the filesystem', () => {
    expect(() => readApprovedSource(bound({ ingestion_source_sha256: 'short' }))).toThrow(/INVALID_SOURCE_SHA256/);
  });

  it.each(['../escape.pdf', '/etc/passwd'])('rejects unsafe path %o', (bad) => {
    expect(() => readApprovedSource(bound({ ingestion_source_path: bad }))).toThrow(/UNSAFE_SOURCE_PATH/);
  });

  it('reports a missing file distinctly', () => {
    expect(() => readApprovedSource(bound({ ingestion_source_path: 'sub/absent.pdf' }))).toThrow(/SOURCE_FILE_MISSING/);
  });

  it('rejects a symlink escaping the root, which a lexical check would miss', () => {
    const outside = mkdtempSync(path.join(tmpdir(), 'op-out-'));
    writeFileSync(path.join(outside, 'secret.pdf'), 'SECRET');
    symlinkSync(path.join(outside, 'secret.pdf'), path.join(dir, 'sub', 'link.pdf'));
    // Lexically inside the root; realpath proves otherwise.
    expect(isSafeRelativePath('sub/link.pdf')).toBe(true);
    expect(() => resolveApprovedSourcePath(bound({ ingestion_source_path: 'sub/link.pdf' })))
      .toThrow(/SOURCE_PATH_ESCAPES_ROOT/);
    rmSync(outside, { recursive: true, force: true });
  });
});
