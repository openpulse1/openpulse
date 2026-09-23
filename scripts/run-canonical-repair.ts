/**
 * Runs approved canonical repairs one document at a time, logging each run and
 * stopping at the first failure.
 *
 * Usage:
 *   npx tsx scripts/run-canonical-repair.ts --log-dir=<dir> <SOURCE_ID> [<SOURCE_ID> ...]
 *
 * Each id goes through the single-document runner on its own:
 *   npx tsx scripts/ingest-canonical-documents.ts --phase=repair --execute --source-id=<ID>
 * so every refusal, preflight and verification in that runner still applies.
 * This wrapper adds no targeting of its own and never passes more than one id.
 *
 * Output is written to <dir>/run-<ID>.log as well as the terminal. A failure is
 * any of: the runner exiting non-zero or by signal, the runner failing to
 * start, the log failing to open (the runner is then never started), a write
 * to the log failing, or the log failing to flush. On any failure the sequence
 * stops before the next document and this process exits non-zero. A shell
 * pipeline through `tee` cannot give that guarantee: without pipefail it
 * reports tee's success, not the runner's failure.
 *
 * A log-write failure does NOT interrupt a runner already in progress — stopping
 * a promotion mid-flight is worse than an incomplete log. That document is
 * allowed to finish; the sequence still stops.
 */

import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Writable } from 'node:stream';

/** Register ids are opaque tokens, not paths or patterns. */
const SOURCE_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export interface SequenceOptions {
  logDir: string;
  /** The command for one document. Defaults to the single-document runner. */
  commandFor?: (sourceId: string) => { command: string; args: string[] };
  /** Opens a document's log. Defaults to an exclusive create in logDir. */
  openLog?: (logPath: string) => Writable;
  /** Where live output is echoed. */
  echo?: (text: string) => void;
}

export interface SequenceResult {
  exitCode: number;
  completed: string[];
  failed: { sourceId: string; reason: string } | null;
  notStarted: string[];
}

export function productionCommand(sourceId: string): { command: string; args: string[] } {
  return {
    command: 'npx',
    args: ['tsx', 'scripts/ingest-canonical-documents.ts', '--phase=repair', '--execute', `--source-id=${sourceId}`],
  };
}

export function validateSequence(sourceIds: string[]): string | null {
  if (sourceIds.length === 0) return 'at least one source id is required';
  const malformed = sourceIds.find((id) => !SOURCE_ID_SHAPE.test(id));
  if (malformed !== undefined) return `malformed source id: ${malformed}`;
  const duplicate = sourceIds.find((id, i) => sourceIds.indexOf(id) !== i);
  if (duplicate !== undefined) return `source id given more than once: ${duplicate}`;
  return null;
}

interface DocumentOutcome { ok: boolean; reason: string }

/** Mutable state shared by one document's log and runner callbacks. */
interface RunState {
  logError: string | null;
  started: boolean;
  settled: boolean;
  finish: (outcome: DocumentOutcome) => void;
}

/** The runner's exit decides first; a clean exit with a failed log still fails. */
function outcomeOf(code: number | null, signal: NodeJS.Signals | null, logError: string | null): DocumentOutcome {
  if (code !== 0) return { ok: false, reason: signal ? `runner stopped by signal ${signal}` : `runner exited ${code}` };
  if (logError !== null) return { ok: false, reason: `runner succeeded but its log failed: ${logError}` };
  return { ok: true, reason: 'ok' };
}

/** Starts the runner once the log is confirmed open. A log that failed first
 *  has already settled this document as failed. */
function startRunner(sourceId: string, options: Required<SequenceOptions>, log: Writable, state: RunState): void {
  if (state.settled) return;
  state.started = true;
  const { command, args } = options.commandFor(sourceId);
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const forward = (chunk: Buffer) => {
    options.echo(chunk.toString());
    if (state.logError === null) log.write(chunk);
  };
  child.stdout.on('data', forward);
  child.stderr.on('data', forward);
  child.on('error', (err) => {
    log.end();
    state.finish({ ok: false, reason: `runner could not start: ${message(err)}` });
  });
  child.on('close', (code, signal) => {
    // An errored log cannot be trusted to flush; decide now. Otherwise wait
    // for the flush itself, which can also fail.
    if (state.logError !== null || log.destroyed) {
      state.finish(outcomeOf(code, signal, state.logError));
      return;
    }
    const conclude = () => state.finish(outcomeOf(code, signal, state.logError));
    log.once('finish', conclude);
    log.once('error', conclude);
    log.end();
  });
}

/** Opens the log, runs one document, and settles only after the runner has
 *  exited AND the log has flushed. */
function runOne(sourceId: string, options: Required<SequenceOptions>): Promise<DocumentOutcome> {
  const logPath = path.join(options.logDir, `run-${sourceId}.log`);
  let log: Writable;
  try {
    log = options.openLog(logPath);
  } catch (err) {
    return Promise.resolve({ ok: false, reason: `log could not be opened (${logPath}): ${message(err)}` });
  }

  return new Promise((resolve) => {
    const state: RunState = {
      logError: null,
      started: false,
      settled: false,
      finish: (outcome) => { if (!state.settled) { state.settled = true; resolve(outcome); } },
    };
    log.on('error', (err) => {
      state.logError ??= message(err);
      // A log that fails before the runner starts means the runner never starts.
      if (!state.started) state.finish({ ok: false, reason: `log could not be opened (${logPath}): ${message(err)}` });
    });
    const begin = () => startRunner(sourceId, options, log, state);
    if ((log as Writable & { pending?: boolean }).pending === true) log.once('ready', begin);
    else setImmediate(begin);
  });
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function runRepairSequence(sourceIds: string[], options: SequenceOptions): Promise<SequenceResult> {
  const invalid = validateSequence(sourceIds);
  if (invalid) return { exitCode: 2, completed: [], failed: { sourceId: '', reason: invalid }, notStarted: [...sourceIds] };

  const resolved: Required<SequenceOptions> = {
    logDir: options.logDir,
    commandFor: options.commandFor ?? productionCommand,
    openLog: options.openLog ?? ((logPath) => createWriteStream(logPath, { flags: 'wx' })),
    echo: options.echo ?? ((text) => process.stdout.write(text)),
  };

  const completed: string[] = [];
  for (const [index, sourceId] of sourceIds.entries()) {
    const outcome = await runOne(sourceId, resolved);
    if (!outcome.ok) {
      return { exitCode: 1, completed, failed: { sourceId, reason: outcome.reason }, notStarted: sourceIds.slice(index + 1) };
    }
    completed.push(sourceId);
  }
  return { exitCode: 0, completed, failed: null, notStarted: [] };
}

export async function main(argv: string[]): Promise<number> {
  const logDirArg = argv.find((a) => a.startsWith('--log-dir='));
  const unknown = argv.filter((a) => a.startsWith('--') && !a.startsWith('--log-dir='));
  const sourceIds = argv.filter((a) => !a.startsWith('--'));
  const logDir = logDirArg?.slice('--log-dir='.length) ?? '';
  if (!logDir || unknown.length > 0) {
    console.error('[repair] usage: --log-dir=<dir> <SOURCE_ID> [<SOURCE_ID> ...]');
    if (unknown.length > 0) console.error(`[repair] unknown argument(s): ${unknown.join(' ')}`);
    return 2;
  }

  const result = await runRepairSequence(sourceIds, { logDir });
  for (const id of result.completed) console.log(`[repair] completed ${id}`);
  if (result.failed) {
    console.error(`[repair] STOPPED at ${result.failed.sourceId || '(arguments)'}: ${result.failed.reason}`);
    if (result.notStarted.length > 0) console.error(`[repair] not started: ${result.notStarted.join(' ')}`);
  } else {
    console.log(`[repair] all ${result.completed.length} document(s) completed`);
  }
  return result.exitCode;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (err) => { console.error('[repair] fatal:', message(err)); process.exitCode = 1; }
  );
}
