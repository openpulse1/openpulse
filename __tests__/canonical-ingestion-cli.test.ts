import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  CHUNKER_VERSION,
  CliError,
  PARSER_VERSION,
  SOURCE_ROOTS,
  contentHash,
  parseCliArgs,
  parseRegisterCsv,
  preflightExecution,
  prepareDocument,
  publishDocument,
  resolveTargets,
  runCanonicalIngestion,
  type ExecutionDeps,
  type PreparedDocument,
  type RegisterRow,
} from '@/scripts/ingest-canonical-documents';

// ---------------------------------------------------------------------------
// Single-document execution: every refusal happens before credentials load,
// a replay of a promoted artifact is refused before the first write, failure
// before promotion leaves the previous document live, and a promotion is
// verified — including that no other document moved.
//
// The fake database below models the documented behaviour of
// promote_staged_document() (validated against PostgreSQL in the staging
// migration's suite) and records every write, so "nothing was written" is an
// assertion rather than an assumption.
// ---------------------------------------------------------------------------

const REGISTER_PATH = path.join(process.cwd(), 'docs/phase-3/canonical-source-register.csv');
const shippedText = () => readFileSync(REGISTER_PATH, 'utf8');
const shipped = () => parseRegisterCsv(shippedText());
const COMPLETED_REPAIRS = ['KB-016', 'KB-018', 'KB-021', 'KB-022', 'KB-023', 'KB-024', 'KB-025', 'KB-026'];

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

describe('parseCliArgs refuses anything ambiguous', () => {
  it.each([
    [[], /--phase is required/],
    [['--dry-run'], /--phase is required/],
    [['--phase=repairs', '--dry-run'], /unknown --phase=repairs/],
    [['--phase=repair', '--phase=new', '--dry-run'], /--phase given more than once/],
    [['--phase=repair'], /one of --dry-run or --execute is required/],
    [['--phase=repair', '--dry-run', '--execute', '--source-id=KB-016'], /mutually exclusive/],
    [['--phase=repair', '--execute'], /--execute requires exactly one --source-id/],
    [['--phase=repair', '--execute', '--source-id=KB-016', '--source-id=KB-018'], /exactly one --source-id in this release, got 2/],
    [['--phase=repair', '--dry-run', '--source-id=KB-016', '--source-id=KB-016'], /given more than once/],
    [['--phase=repair', '--dry-run', '--source-id=../KB-016'], /malformed --source-id/],
    [['--phase=repair', '--dry-run', '--source-id='], /malformed --source-id/],
    [['--phase=repair', '--dry-run', '--source-id=KB 016'], /malformed --source-id/],
    [['--phase=repair', '--execute=yes', '--source-id=KB-016'], /unknown argument: --execute=yes/],
    [['--phase=repair', '--dryrun'], /unknown argument: --dryrun/],
    [['--phase=repair', '--dry-run', '--source=KB-016'], /unknown argument: --source=KB-016/],
    [['--phase=repair', '--dry-run', '--all'], /unknown argument: --all/],
  ])('%j', (argv, message) => {
    expect(() => parseCliArgs(argv)).toThrow(CliError);
    expect(() => parseCliArgs(argv)).toThrow(message);
  });

  it('accepts a whole-phase dry run', () => {
    expect(parseCliArgs(['--phase=repair', '--dry-run'])).toEqual({ phase: 'repair', mode: 'dry-run', sourceIds: [] });
  });

  it('accepts exactly one execute target', () => {
    expect(parseCliArgs(['--execute', '--source-id=KB-016', '--phase=repair']))
      .toEqual({ phase: 'repair', mode: 'execute', sourceIds: ['KB-016'] });
  });
});

describe('resolveTargets against the shipped register', () => {
  it('the repair phase is empty after all eight repairs have completed', () => {
    expect(resolveTargets(shipped(), 'repair', [])).toEqual([]);
  });

  it.each(COMPLETED_REPAIRS)('%s is refused because its repair is complete', (id) => {
    expect(() => resolveTargets(shipped(), 'repair', [id])).toThrow(
      `--source-id=${id} is not eligible: disposition=leave_unchanged is not repair_replace`
    );
  });

  it('a new-ingest row is refused in the repair phase and blocked in the new phase', () => {
    const blocked = shipped().find((r) => r.ingestion_disposition === 'new_ingest' && r.retrieval_eligibility === 'blocked')!;
    expect(() => resolveTargets(shipped(), 'repair', [blocked.source_id])).toThrow(/disposition=new_ingest/);
    expect(() => resolveTargets(shipped(), 'new', [blocked.source_id])).toThrow(/retrieval_eligibility=blocked/);
  });

  it('the new phase selects the sixteen reviewed 2026/electoral rows', () => {
    const rows = shipped();
    const remaining = rows.filter((r) => r.ingestion_disposition === 'new_ingest');
    expect(remaining).toHaveLength(39);
    // The sixteen newly-reviewed rows are the only eligible new-ingest targets.
    expect(resolveTargets(rows, 'new', []).map((r) => r.source_id)).toEqual([
      'SRC-002', 'SRC-003', 'SRC-004', 'SRC-005', 'SRC-006', 'SRC-007',
      'SRC-008', 'SRC-009', 'SRC-010', 'SRC-011', 'SRC-013', 'SRC-014',
      'SRC-015', 'SRC-016', 'SRC-017', 'SRC-018',
    ]);
    // The twenty-three earlier new-ingest rows remain blocked and unselectable.
    const blocked = remaining.filter((r) => r.retrieval_eligibility === 'blocked');
    expect(blocked).toHaveLength(23);
    for (const r of blocked) {
      expect(() => resolveTargets(rows, 'new', [r.source_id])).toThrow(/not eligible/);
    }
  });

  it('an unknown id is reported as unknown, not as blocked', () => {
    expect(() => resolveTargets(shipped(), 'repair', ['KB-999'])).toThrow(/KB-999 is not in the register/);
  });

  it('returns register order for controlled pending repairs', () => {
    const pending = shipped().map((r) => ['KB-016', 'KB-026'].includes(r.source_id)
      ? { ...r, current_production_state: 'damaged', ingestion_disposition: 'repair_replace' } : r);
    expect(resolveTargets(pending, 'repair', ['KB-026', 'KB-016']).map((r) => r.source_id)).toEqual(['KB-016', 'KB-026']);
  });
});

// ---------------------------------------------------------------------------
// A real, parseable PDF and a register row bound to it
// ---------------------------------------------------------------------------

function minimalPdf(lines: string[]): Buffer {
  const esc = (s: string) => s.replace(/[\\()]/g, (c) => `\\${c}`);
  const shown = lines.map((l) => '(' + esc(l) + ") '").join(' ');
  const stream = `BT /F1 9 Tf 40 800 Td 11 TL ${shown} ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const PDF = minimalPdf(Array.from({ length: 40 }, (_, i) =>
  `Clause ${i + 1} commits the party to reliable water delivery and audited municipal budgets in every ward.`));
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const TEST_TITLE = 'Test Party 2024 Election Manifesto';

/** The shipped register plus one eligible repair row bound to the test PDF. */
function registerWithTestRow(fileHash = sha(PDF)): string {
  const text = shippedText().trimEnd();
  const header = text.split('\n')[0].split(',');
  const anc = text.split('\n').find((l) => l.startsWith('KB-016,'))!.split(',');
  const cell = (name: string) => header.indexOf(name);
  anc[cell('source_id')] = 'KB-900';
  anc[cell('source_title')] = TEST_TITLE;
  anc[cell('local_path')] = '03_Party_Manifestos/test.pdf';
  anc[cell('ingestion_source_path')] = 'test.pdf';
  anc[cell('ingestion_source_sha256')] = fileHash;
  // Execution tests use a pending fixture, independently of completed live repairs.
  anc[cell('current_production_state')] = 'damaged';
  anc[cell('ingestion_disposition')] = 'repair_replace';
  anc[cell('notes')] = 'Offline pending repair fixture';
  return `${text}\n${anc.join(',')}\n`;
}

let root: string;
let originalRepaired: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'op-cli-'));
  writeFileSync(path.join(root, 'test.pdf'), PDF);
  originalRepaired = SOURCE_ROOTS.repaired;
  SOURCE_ROOTS.repaired = root;
});
afterEach(() => {
  SOURCE_ROOTS.repaired = originalRepaired;
  rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// In-memory production
// ---------------------------------------------------------------------------

interface RunRow {
  id: string; source_title: string; state: string; source_file_hash: string | null;
  source_content_hash: string | null; parser_version: string | null; chunker_version: string | null;
  expected_chunk_count: number | null;
}
/** A knowledge_chunks row with every column promotion writes. */
interface ChunkRow {
  id: string; source_title: string; title: string; document_type: string; institution: string | null;
  content: string; chunk_index: number; total_chunks: number; language: string; token_count: number;
  embedding: number[] | null; embedding_model_version: string; classification_status: string;
  content_hash: string; ingestion_source: string; ingestion_method: string; ingestion_batch_id: string | null;
  ingestion_version: string; source_document_version: string | null; fts: string | null;
}
interface StagingRow {
  ingestion_run_id: string; chunk_index: number; content: string; content_hash: string;
  embedding: number[]; token_count: number; document_type: string; institution: string | null;
}

interface FakeOptions {
  failStagingInsert?: boolean;
  promoteError?: string;
  promoteReturns?: Record<string, unknown>;
  /** A faulty promotion that also removes a row of another document. */
  tamperOtherDocument?: boolean;
  /** A faulty promotion that stores a different hash than was staged. */
  tamperTarget?: boolean;
  /** The swap commits but the response is lost, so the caller sees an error. */
  commitThenError?: boolean;
  /** Corrupts production after an otherwise correct promotion. */
  afterPromote?: (db: { chunks: ChunkRow[] }, runSourceTitle: string) => void;
}

function fakeProduction(seed: { runs?: RunRow[]; chunks?: ChunkRow[] } = {}, options: FakeOptions = {}) {
  const db = { runs: [...(seed.runs ?? [])], chunks: [...(seed.chunks ?? [])], staging: [] as StagingRow[] };
  const writes: string[] = [];
  let nextId = 1;

  class Chain implements PromiseLike<{ data: unknown; error: { message: string } | null }> {
    private op: 'select' | 'insert' | 'delete' | 'update' = 'select';
    private payload: unknown;
    private eqs: Array<[string, unknown]> = [];
    private neqs: Array<[string, unknown]> = [];
    private rangeFrom = 0;
    private rangeTo = Number.MAX_SAFE_INTEGER;
    private returnSingle = false;
    constructor(private readonly table: string) {}
    select() { return this; }
    order() { return this; }
    range(from: number, to: number) { this.rangeFrom = from; this.rangeTo = to; return this; }
    eq(column: string, value: unknown) { this.eqs.push([column, value]); return this; }
    neq(column: string, value: unknown) { this.neqs.push([column, value]); return this; }
    single() { this.returnSingle = true; return this; }
    insert(payload: unknown) { this.op = 'insert'; this.payload = payload; return this; }
    delete() { this.op = 'delete'; return this; }
    update(payload: unknown) { this.op = 'update'; this.payload = payload; return this; }

    private rows(): Array<Record<string, unknown>> {
      if (this.table === 'knowledge_ingestion_runs') return db.runs as unknown as Array<Record<string, unknown>>;
      if (this.table === 'knowledge_chunks') return db.chunks as unknown as Array<Record<string, unknown>>;
      return db.staging as unknown as Array<Record<string, unknown>>;
    }
    private matches(row: Record<string, unknown>) {
      return this.eqs.every(([c, v]) => row[c] === v) && this.neqs.every(([c, v]) => row[c] !== v);
    }
    private insertRows() {
      if (this.table === 'knowledge_chunk_staging') {
        if (options.failStagingInsert) return { data: null, error: { message: 'simulated staging failure' } };
        db.staging.push(...(this.payload as StagingRow[]));
        return { data: null, error: null };
      }
      const run = { ...(this.payload as object), id: `run-${nextId++}` } as RunRow;
      db.runs.push(run);
      return { data: this.returnSingle ? { id: run.id } : [run], error: null };
    }
    private deleteRows() {
      const keep = this.rows().filter((r) => !this.matches(r));
      if (this.table === 'knowledge_chunk_staging') db.staging = keep as unknown as StagingRow[];
      return { data: null, error: null };
    }
    private updateRows() {
      for (const r of this.rows()) if (this.matches(r)) Object.assign(r, this.payload);
      return { data: null, error: null };
    }
    private selectRows() {
      const data = this.rows().filter((r) => this.matches(r))
        .slice(this.rangeFrom, this.rangeTo + 1).map((r) => ({ ...r }));
      return { data, error: null };
    }
    private run() {
      if (this.op === 'select') return this.selectRows();
      writes.push(`${this.op}:${this.table}`);
      if (this.op === 'insert') return this.insertRows();
      if (this.op === 'delete') return this.deleteRows();
      return this.updateRows();
    }
    then<A, B>(ok?: ((v: { data: unknown; error: { message: string } | null }) => A | PromiseLike<A>) | null,
      bad?: ((reason: unknown) => B | PromiseLike<B>) | null): PromiseLike<A | B> {
      return Promise.resolve(this.run()).then(ok, bad);
    }
  }

  const supabase = {
    from: (table: string) => new Chain(table),
    rpc: async (name: string, args: { p_run_id: string }) => {
      writes.push(`rpc:${name}`);
      if (options.promoteError) return { data: null, error: { message: options.promoteError } };
      if (options.promoteReturns) return { data: options.promoteReturns, error: null };
      const run = db.runs.find((r) => r.id === args.p_run_id)!;
      if (run.state === 'promoted') return { data: { promoted: false, already_promoted: true }, error: null };
      const staged = db.staging.filter((s) => s.ingestion_run_id === run.id).sort((a, b) => a.chunk_index - b.chunk_index);
      if (staged.length !== run.expected_chunk_count) {
        return { data: null, error: { message: `staged ${staged.length} chunks, expected ${run.expected_chunk_count}` } };
      }
      const replaced = db.chunks.filter((c) => c.source_title === run.source_title).length;
      db.chunks = db.chunks.filter((c) => c.source_title !== run.source_title);
      // The columns promote_staged_document() writes, in the same way.
      db.chunks.push(...staged.map((s): ChunkRow => ({
        id: `c-${nextId++}`, source_title: run.source_title, title: run.source_title,
        document_type: s.document_type, institution: s.institution, content: s.content,
        chunk_index: s.chunk_index, total_chunks: staged.length, language: 'en', token_count: s.token_count,
        embedding: s.embedding, embedding_model_version: 'text-embedding-3-small', classification_status: 'review',
        content_hash: options.tamperTarget ? `x${s.content_hash.slice(1)}` : s.content_hash,
        ingestion_source: 'openpulse_kb_library', ingestion_method: 'manual', ingestion_batch_id: run.id,
        ingestion_version: `${PARSER_VERSION}+${CHUNKER_VERSION}`, source_document_version: run.source_content_hash,
        fts: `'${s.chunk_index}':1 ${s.content.slice(0, 24)}`,
      })));
      if (options.tamperOtherDocument) db.chunks.splice(db.chunks.findIndex((c) => c.source_title !== run.source_title), 1);
      options.afterPromote?.(db, run.source_title);
      run.state = 'promoted';
      db.staging = db.staging.filter((s) => s.ingestion_run_id !== run.id);
      if (options.commitThenError) return { data: null, error: { message: 'connection reset after commit' } };
      return { data: { run_id: run.id, promoted: true, already_promoted: false, chunks: staged.length, replaced_chunks: replaced }, error: null };
    },
  };
  return { db, writes, supabase: supabase as unknown as SupabaseClient };
}

function legacyRow(id: string, title: string, index: number, count: number, content: string): ChunkRow {
  return {
    id, source_title: title, title, document_type: 'manifesto', institution: null, content,
    chunk_index: index, total_chunks: count, language: 'en', token_count: Math.ceil(content.length / 4),
    embedding: [content.length, index], embedding_model_version: 'text-embedding-3-small', classification_status: 'review',
    content_hash: sha(content), ingestion_source: 'openpulse_kb_library', ingestion_method: 'manual',
    ingestion_batch_id: 'legacy', ingestion_version: 'v1_legacy_migration', source_document_version: null,
    fts: `'legacy':1 ${content.slice(0, 16)}`,
  };
}
const otherDocuments = (): ChunkRow[] =>
  [0, 1, 2].map((i) => legacyRow(`o-${i}`, 'DA 2024 Election Manifesto', i, 3, `DA passage ${i} on energy and water`));
const damagedTarget = (): ChunkRow[] =>
  [0, 1].map((i) => legacyRow(`t-${i}`, TEST_TITLE, i, 2, `truncated old passage ${i}`));

async function prepared(): Promise<PreparedDocument> {
  const row = parseRegisterCsv(registerWithTestRow()).find((r) => r.source_id === 'KB-900') as RegisterRow;
  const outcome = await prepareDocument(row);
  if (outcome.status !== 'ready') throw new Error(`test document not prepared: ${outcome.reason}`);
  return outcome.prepared;
}

function promotedRunFor(p: PreparedDocument, over: Partial<RunRow> = {}): RunRow {
  return {
    id: 'run-previous', source_title: TEST_TITLE, state: 'promoted', source_file_hash: p.extraction.sourceSha256,
    source_content_hash: p.sourceContentHash, parser_version: PARSER_VERSION, chunker_version: CHUNKER_VERSION,
    expected_chunk_count: p.chunks.length, ...over,
  };
}

const embedder = (calls: string[][], fail = false, drop = 0) => async (texts: string[]) => {
  calls.push(texts);
  if (fail) throw new Error('simulated provider failure');
  return texts.slice(drop).map((t) => [t.length]);
};

// ---------------------------------------------------------------------------
// The runner: refusals never reach credentials
// ---------------------------------------------------------------------------

describe('every refusal happens before credentials load', () => {
  const run = async (argv: string[], registerText = registerWithTestRow()) => {
    const loader = vi.fn(async (): Promise<ExecutionDeps> => { throw new Error('credentials must not load'); });
    const code = await runCanonicalIngestion(argv, { readRegister: () => registerText, loadExecutionDeps: loader });
    return { code, loaderCalls: loader.mock.calls.length };
  };

  it.each([
    ['invalid flags', ['--phase=repair', '--execute']],
    ['two targets', ['--phase=repair', '--execute', '--source-id=KB-016', '--source-id=KB-018']],
    ['an unknown id', ['--phase=repair', '--execute', '--source-id=KB-999']],
  ])('%s', async (_label, argv) => {
    expect(await run(argv)).toEqual({ code: 1, loaderCalls: 0 });
  });

  it.each(COMPLETED_REPAIRS)('completed repair %s never loads credentials', async (id) => {
    expect(await run(['--phase=repair', '--execute', `--source-id=${id}`], shippedText()))
      .toEqual({ code: 1, loaderCalls: 0 });
    expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toContain(
      `--source-id=${id} is not eligible: disposition=leave_unchanged is not repair_replace`
    );
  });

  it('a whole-phase dry run with no pending repairs never loads credentials', async () => {
    expect(await run(['--phase=repair', '--dry-run'], shippedText())).toEqual({ code: 0, loaderCalls: 0 });
  });

  it('a blocked new-ingest source', async () => {
    const blocked = shipped().find((r) => r.ingestion_disposition === 'new_ingest' && r.retrieval_eligibility === 'blocked')!;
    expect(await run(['--phase=new', '--execute', `--source-id=${blocked.source_id}`])).toEqual({ code: 1, loaderCalls: 0 });
  });

  it('a source file that changed since review', async () => {
    writeFileSync(path.join(root, 'test.pdf'), Buffer.concat([PDF, Buffer.from(' ')]));
    expect(await run(['--phase=repair', '--execute', '--source-id=KB-900'])).toEqual({ code: 1, loaderCalls: 0 });
    expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toMatch(/SOURCE_FILE_HASH_MISMATCH/);
  });

  it('a missing source file', async () => {
    rmSync(path.join(root, 'test.pdf'));
    expect(await run(['--phase=repair', '--execute', '--source-id=KB-900'])).toEqual({ code: 1, loaderCalls: 0 });
    expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toMatch(/SOURCE_FILE_MISSING/);
  });

  it('an invalid register', async () => {
    expect(await run(['--phase=repair', '--execute', '--source-id=KB-900'], 'not,a,register\n1,2,3\n'))
      .toEqual({ code: 1, loaderCalls: 0 });
  });

  it('a dry run never loads credentials, even for a real document', async () => {
    expect(await run(['--phase=repair', '--dry-run', '--source-id=KB-900'])).toEqual({ code: 0, loaderCalls: 0 });
  });
});

describe('the execute path, end to end on a real PDF', () => {
  it('prepares, then loads credentials, then preflights, then writes — and verifies', async () => {
    const order: string[] = [];
    const prod = fakeProduction({ chunks: [...otherDocuments(), ...damagedTarget()] });
    const calls: string[][] = [];
    const code = await runCanonicalIngestion(['--phase=repair', '--execute', '--source-id=KB-900'], {
      readRegister: () => registerWithTestRow(),
      loadExecutionDeps: async () => {
        order.push(`load (writes so far: ${prod.writes.length})`);
        return { supabase: prod.supabase, embedBatch: embedder(calls) };
      },
    });
    expect(code).toBe(0);
    expect(order).toEqual(['load (writes so far: 0)']);
    expect(prod.writes[0]).toBe('insert:knowledge_ingestion_runs');
    expect(prod.writes).toContain('rpc:promote_staged_document');
    const target = prod.db.chunks.filter((c) => c.source_title === TEST_TITLE);
    expect(target.every((c) => c.ingestion_batch_id === 'run-1')).toBe(true);
    expect(prod.db.chunks.filter((c) => c.source_title !== TEST_TITLE)).toEqual(otherDocuments());
  });

  it('refuses a fresh run of an artifact that is already promoted, with nothing written or embedded', async () => {
    const p = await prepared();
    const prod = fakeProduction({ runs: [promotedRunFor(p)], chunks: otherDocuments() });
    const calls: string[][] = [];
    const code = await runCanonicalIngestion(['--phase=repair', '--execute', '--source-id=KB-900'], {
      readRegister: () => registerWithTestRow(),
      loadExecutionDeps: async () => ({ supabase: prod.supabase, embedBatch: embedder(calls) }),
    });
    expect(code).toBe(1);
    expect(prod.writes).toEqual([]);
    expect(calls).toEqual([]);
    expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toMatch(/ALREADY_PROMOTED: run run-previous/);
  });
});

// ---------------------------------------------------------------------------
// Preflight
// ---------------------------------------------------------------------------

describe('preflight distinguishes a replay from a genuine new version', () => {
  it('an identical promoted artifact is refused', async () => {
    const p = await prepared();
    const prod = fakeProduction({ runs: [promotedRunFor(p)] });
    await expect(preflightExecution(prod.supabase, p)).rejects.toThrow(/ALREADY_PROMOTED/);
    expect(prod.writes).toEqual([]);
  });

  it.each([
    ['a different source file', { source_file_hash: sha('older file') }],
    ['a different extraction', { source_content_hash: sha('older text') }],
    ['a different chunker', { chunker_version: 'pmg_chunk_v0' }],
    ['a different chunk count', { expected_chunk_count: 1 }],
  ])('a promoted run of %s does not block', async (_label, over) => {
    const p = await prepared();
    const prod = fakeProduction({ runs: [promotedRunFor(p, over)], chunks: damagedTarget() });
    await expect(preflightExecution(prod.supabase, p)).resolves.toBeDefined();
  });

  it('failed and abandoned runs do not block a retry', async () => {
    const p = await prepared();
    const prod = fakeProduction({
      runs: [promotedRunFor(p, { id: 'r-failed', state: 'failed' }), promotedRunFor(p, { id: 'r-abandoned', state: 'abandoned' })],
      chunks: damagedTarget(),
    });
    await expect(preflightExecution(prod.supabase, p)).resolves.toBeDefined();
  });

  it.each(['staging', 'ready'])('a live %s run is refused and named', async (state) => {
    const p = await prepared();
    const prod = fakeProduction({ runs: [promotedRunFor(p, { id: 'r-live', state, source_file_hash: sha('x') })] });
    await expect(preflightExecution(prod.supabase, p)).rejects.toThrow(/LIVE_RUN_EXISTS: run r-live/);
    expect(prod.writes).toEqual([]);
  });

  it('identical content already live is refused even without a run record', async () => {
    const p = await prepared();
    const live = p.chunks.map((text, i) => legacyRow(`l-${i}`, TEST_TITLE, i, p.chunks.length, text));
    const prod = fakeProduction({ chunks: live });
    await expect(preflightExecution(prod.supabase, p)).rejects.toThrow(/ALREADY_PUBLISHED/);
  });

  it('fingerprints the target and every other document before anything changes', async () => {
    const p = await prepared();
    const prod = fakeProduction({ chunks: [...otherDocuments(), ...damagedTarget()] });
    const before = await preflightExecution(prod.supabase, p);
    expect(before.target).toMatchObject({ rows: 2, minIndex: 0, maxIndex: 1, batchIds: ['legacy'] });
    expect(before.others).toMatchObject({ rows: 3, documents: 1 });
  });
});

// ---------------------------------------------------------------------------
// Publication and recovery boundaries
// ---------------------------------------------------------------------------

describe('failure before promotion leaves the previous document live', () => {
  async function attempt(options: FakeOptions, failEmbedding = false) {
    const p = await prepared();
    const prod = fakeProduction({ chunks: [...otherDocuments(), ...damagedTarget()] }, options);
    const before = await preflightExecution(prod.supabase, p);
    const calls: string[][] = [];
    const error = await publishDocument(p, { supabase: prod.supabase, embedBatch: embedder(calls, failEmbedding) }, before)
      .then(() => null, (e: Error) => e);
    return { prod, error };
  }

  const expectPreviousDocumentIntact = (prod: ReturnType<typeof fakeProduction>) => {
    expect(prod.db.chunks.filter((c) => c.source_title === TEST_TITLE)).toEqual(damagedTarget());
    expect(prod.db.chunks.filter((c) => c.source_title !== TEST_TITLE)).toEqual(otherDocuments());
    expect(prod.db.staging).toEqual([]);
    expect(prod.db.runs[0]).toMatchObject({ state: 'failed' });
  };

  it('an embedding failure', async () => {
    const { prod, error } = await attempt({}, true);
    expect(error?.message).toMatch(/simulated provider failure/);
    expect(prod.writes).not.toContain('rpc:promote_staged_document');
    expectPreviousDocumentIntact(prod);
  });

  it('a staging insert failure', async () => {
    const { prod, error } = await attempt({ failStagingInsert: true });
    expect(error?.message).toMatch(/staging insert failed at offset 0/);
    expect(prod.writes).not.toContain('rpc:promote_staged_document');
    expectPreviousDocumentIntact(prod);
  });

  it('a promotion error', async () => {
    const { prod, error } = await attempt({ promoteError: 'Promotion failed: simulated' });
    expect(error?.message).toMatch(/promotion failed/);
    expectPreviousDocumentIntact(prod);
  });

  it('a provider response with fewer vectors than chunks', async () => {
    const p = await prepared();
    const prod = fakeProduction({ chunks: [...otherDocuments(), ...damagedTarget()] });
    const before = await preflightExecution(prod.supabase, p);
    const error = await publishDocument(p, { supabase: prod.supabase, embedBatch: embedder([], false, 1) }, before)
      .then(() => null, (e: Error) => e);
    expect(error?.message).toMatch(/embedding count \d+ does not match \d+ chunks/);
    expect(prod.writes).not.toContain('insert:knowledge_chunk_staging');
    expectPreviousDocumentIntact(prod);
  });

  it('a promotion that reports it published nothing', async () => {
    const { prod, error } = await attempt({ promoteReturns: { promoted: false, already_promoted: true } });
    expect(error?.message).toMatch(/promotion did not publish/);
    expectPreviousDocumentIntact(prod);
  });
});

describe('a completed promotion is verified against production', () => {
  async function promote(options: FakeOptions = {}) {
    const p = await prepared();
    const prod = fakeProduction({ chunks: [...otherDocuments(), ...damagedTarget()] }, options);
    const before = await preflightExecution(prod.supabase, p);
    const result = await publishDocument(p, { supabase: prod.supabase, embedBatch: embedder([]) }, before)
      .then((r) => ({ report: r, error: null }), (e: Error) => ({ report: null, error: e }));
    return { p, prod, ...result };
  }

  it('the target holds exactly the prepared chunks and nothing else moved', async () => {
    const { p, prod, report } = await promote();
    expect(report!.after.target).toMatchObject({ rows: p.chunks.length, minIndex: 0, batchIds: [report!.runId] });
    expect(report!.after.others).toEqual(report!.before.others);
    expect(report!.promotion.replaced_chunks).toBe(2);
    const stored = prod.db.chunks.filter((c) => c.source_title === TEST_TITLE).sort((a, b) => a.chunk_index - b.chunk_index);
    expect(stored.map((c) => c.content_hash)).toEqual(p.chunks.map(contentHash));
  });

  it('a change to another document is reported, and the promoted run is not relabelled failed', async () => {
    const { prod, error } = await promote({ tamperOtherDocument: true });
    expect(error?.message).toMatch(/POST_PROMOTION_VERIFICATION_FAILED.*NON-TARGET DOCUMENTS CHANGED/);
    expect(prod.db.runs[0].state).toBe('promoted');
    expect(prod.writes.filter((w) => w === 'update:knowledge_ingestion_runs')).toEqual([]);
  });

  it('a promotion that committed but lost its response is not relabelled failed', async () => {
    // The caller sees an error and must check the run: production and the run
    // record both truthfully say "promoted", never "failed" with rows swapped.
    const p = await prepared();
    const prod = fakeProduction({ chunks: [...otherDocuments(), ...damagedTarget()] }, { commitThenError: true });
    const before = await preflightExecution(prod.supabase, p);
    const error = await publishDocument(p, { supabase: prod.supabase, embedBatch: embedder([]) }, before)
      .then(() => null, (e: Error) => e);
    expect(error?.message).toMatch(/connection reset after commit/);
    expect(prod.db.runs[0].state).toBe('promoted');
    expect(prod.db.chunks.filter((c) => c.source_title === TEST_TITLE).map((c) => c.content_hash).sort())
      .toEqual([...p.chunkHashes].sort());
  });

  it('a content_hash label that disagrees with the stored text is reported', async () => {
    const { error } = await promote({ tamperTarget: true });
    expect(error?.message).toMatch(/target field content_hash wrong/);
  });
});

// ---------------------------------------------------------------------------
// Corruption the verifier must see. Each case leaves the content_hash label
// looking correct, which is exactly what a label-only check would trust.
// ---------------------------------------------------------------------------

type Corruption = (db: { chunks: ChunkRow[] }, title: string) => void;
const onTarget = (change: (row: ChunkRow) => void): Corruption =>
  (db, title) => db.chunks.filter((c) => c.source_title === title).slice(0, 1).forEach(change);
const onOther = (change: (row: ChunkRow) => void): Corruption =>
  (db, title) => db.chunks.filter((c) => c.source_title !== title).slice(0, 1).forEach(change);

async function promoteWith(afterPromote: Corruption) {
  const p = await prepared();
  const prod = fakeProduction({ chunks: [...otherDocuments(), ...damagedTarget()] }, { afterPromote });
  const before = await preflightExecution(prod.supabase, p);
  return publishDocument(p, { supabase: prod.supabase, embedBatch: embedder([]) }, before)
    .then(() => null, (e: Error) => e);
}

describe('stored target rows are checked field by field, not by label', () => {
  it.each<[string, Corruption, RegExp]>([
    ['a wrong passage under the right label', onTarget((r) => { r.content = 'An unrelated passage about something else entirely.'; }),
      /stored target text differs[\s\S]*target field content wrong/],
    ['total_chunks', onTarget((r) => { r.total_chunks = 99; }), /target field total_chunks wrong on 1 row/],
    ['document_type', onTarget((r) => { r.document_type = 'speech'; }), /target field document_type wrong on 1 row/],
    ['a missing embedding', onTarget((r) => { r.embedding = null; }), /target field embedding wrong on 1 row/],
    ['a different embedding', onTarget((r) => { r.embedding = [0, 0]; }), /target field embedding wrong on 1 row/],
    ['a missing search vector', onTarget((r) => { r.fts = null; }), /target field fts wrong on 1 row/],
    ['provenance', onTarget((r) => { r.source_document_version = 'something else'; }), /target field source_document_version wrong/],
    ['all of the review\'s corruptions at once', onTarget((r) => {
      r.content = 'An unrelated passage about something else entirely.';
      r.total_chunks = 99; r.document_type = 'speech'; r.embedding = null; r.fts = null;
    }), /^(?=[\s\S]*field content wrong)(?=[\s\S]*field total_chunks wrong)(?=[\s\S]*field document_type wrong)(?=[\s\S]*field embedding wrong)(?=[\s\S]*field fts wrong)/],
  ])('%s', async (_label, corruption, message) => {
    const error = await promoteWith(corruption);
    expect(error?.message).toMatch(/POST_PROMOTION_VERIFICATION_FAILED/);
    expect(error?.message).toMatch(message);
  });
});

describe('every column of every other row is compared', () => {
  it.each<[string, Corruption]>([
    ['row id', onOther((r) => { r.id = 'o-replaced'; })],
    // Same position in id order, so only the id itself can reveal the change.
    ['row id, order preserved', onOther((r) => { r.id = `${r.id}a`; })],
    ['ingestion batch', onOther((r) => { r.ingestion_batch_id = 'another-run'; })],
    ['stored text', onOther((r) => { r.content = 'Rewritten DA passage'; })],
    ['document class', onOther((r) => { r.document_type = 'speech'; })],
    ['embedding', onOther((r) => { r.embedding = [1, 1]; })],
    ['all of the review\'s corruptions at once', onOther((r) => {
      r.id = 'o-replaced'; r.ingestion_batch_id = 'another-run'; r.content = 'Rewritten DA passage';
      r.document_type = 'speech'; r.embedding = [1, 1];
    })],
  ])('%s, with title, index and content_hash unchanged', async (_label, corruption) => {
    const error = await promoteWith(corruption);
    expect(error?.message).toMatch(/POST_PROMOTION_VERIFICATION_FAILED.*NON-TARGET DOCUMENTS CHANGED/);
  });
});
