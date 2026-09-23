import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  main,
  productionCommand,
  runRepairSequence,
  validateSequence,
} from '@/scripts/run-canonical-repair';

// ---------------------------------------------------------------------------
// The execution wrapper must stop the sequence on ANY runner or logging
// failure. Every failure here is injected with a harmless local process
// (node -e ...) or a failing log stream; the real ingestion runner is never
// started by this file.
// ---------------------------------------------------------------------------

let dir: string;
let marks: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'op-repair-'));
  marks = path.join(dir, 'started.txt');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** A harmless stand-in runner: records that it started, prints, then exits
 *  with the code (or signal) chosen for its id. */
function fakeRunner(outcomes: Record<string, number | 'SIGTERM'> = {}) {
  return (id: string) => {
    const outcome = outcomes[id] ?? 0;
    const tail = outcome === 'SIGTERM' ? "process.kill(process.pid, 'SIGTERM')" : `process.exit(${outcome})`;
    const script =
      `require('fs').appendFileSync(${JSON.stringify(marks)}, ${JSON.stringify(id + '\n')});` +
      `console.log('runner output for ${id}'); console.error('runner diagnostics for ${id}'); ${tail}`;
    return { command: process.execPath, args: ['-e', script] };
  };
}
const started = () => (existsSync(marks) ? readFileSync(marks, 'utf8').trim().split('\n') : []);
const logOf = (id: string) => readFileSync(path.join(dir, `run-${id}.log`), 'utf8');
const quiet = { echo: () => {} };

describe('the production command', () => {
  it('runs exactly one document through the single-document runner', () => {
    expect(productionCommand('KB-018')).toEqual({
      command: 'npx',
      args: ['tsx', 'scripts/ingest-canonical-documents.ts', '--phase=repair', '--execute', '--source-id=KB-018'],
    });
  });
});

describe('a clean sequence', () => {
  it('runs every document in order and keeps a complete log for each', async () => {
    const result = await runRepairSequence(['KB-018', 'KB-025', 'KB-024'], { logDir: dir, commandFor: fakeRunner(), ...quiet });
    expect(result).toEqual({ exitCode: 0, completed: ['KB-018', 'KB-025', 'KB-024'], failed: null, notStarted: [] });
    expect(started()).toEqual(['KB-018', 'KB-025', 'KB-024']);
    expect(logOf('KB-025')).toContain('runner output for KB-025');
    expect(logOf('KB-025')).toContain('runner diagnostics for KB-025');
  });
});

describe('a runner failure stops the sequence', () => {
  it('a non-zero exit stops before the next document', async () => {
    const result = await runRepairSequence(['KB-018', 'KB-025', 'KB-024'], {
      logDir: dir, commandFor: fakeRunner({ 'KB-025': 17 }), ...quiet,
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.completed).toEqual(['KB-018']);
    expect(result.failed).toEqual({ sourceId: 'KB-025', reason: 'runner exited 17' });
    expect(result.notStarted).toEqual(['KB-024']);
    expect(started()).toEqual(['KB-018', 'KB-025']);
    // The failing run's own output is still kept as evidence.
    expect(logOf('KB-025')).toContain('runner output for KB-025');
  });

  it('a runner killed by a signal stops the sequence', async () => {
    const result = await runRepairSequence(['KB-018', 'KB-025'], {
      logDir: dir, commandFor: fakeRunner({ 'KB-018': 'SIGTERM' }), ...quiet,
    });
    expect(result.failed?.reason).toMatch(/signal SIGTERM/);
    expect(started()).toEqual(['KB-018']);
  });

  it('a runner that cannot start stops the sequence', async () => {
    const result = await runRepairSequence(['KB-018', 'KB-025'], {
      logDir: dir, commandFor: () => ({ command: path.join(dir, 'no-such-program'), args: [] }), ...quiet,
    });
    expect(result.failed).toMatchObject({ sourceId: 'KB-018' });
    expect(result.failed?.reason).toMatch(/runner could not start/);
    expect(result.notStarted).toEqual(['KB-025']);
  });
});

describe('a logging failure stops the sequence', () => {
  it('a log directory that does not exist: the runner never starts', async () => {
    const result = await runRepairSequence(['KB-018'], {
      logDir: path.join(dir, 'missing'), commandFor: fakeRunner(), ...quiet,
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.failed?.reason).toMatch(/log could not be opened/);
    expect(started()).toEqual([]);
  });

  it('an existing log is never overwritten: that document does not start', async () => {
    writeFileSync(path.join(dir, 'run-KB-025.log'), 'evidence from an earlier attempt');
    const result = await runRepairSequence(['KB-018', 'KB-025', 'KB-024'], { logDir: dir, commandFor: fakeRunner(), ...quiet });
    expect(result.completed).toEqual(['KB-018']);
    expect(result.failed?.reason).toMatch(/log could not be opened/);
    expect(started()).toEqual(['KB-018']);
    expect(logOf('KB-025')).toBe('evidence from an earlier attempt');
  });

  it('a log that cannot be opened by the logger: the runner never starts', async () => {
    const result = await runRepairSequence(['KB-018'], {
      logDir: dir, commandFor: fakeRunner(), ...quiet,
      openLog: () => { throw new Error('EACCES: simulated'); },
    });
    expect(result.failed?.reason).toMatch(/log could not be opened.*EACCES/);
    expect(started()).toEqual([]);
  });

  it('a log that fails before the runner starts: the runner never starts', async () => {
    const earlyFailure = () => {
      const stream = new Writable({ write(_c, _e, done) { done(); } });
      process.nextTick(() => stream.emit('error', new Error('EROFS: simulated')));
      return stream;
    };
    const result = await runRepairSequence(['KB-018', 'KB-025'], {
      logDir: dir, commandFor: fakeRunner(), openLog: earlyFailure, ...quiet,
    });
    expect(result.failed?.reason).toMatch(/log could not be opened.*EROFS/);
    expect(started()).toEqual([]);
  });

  it('a write failure mid-run lets that document finish, then stops', async () => {
    const failingLog = () => new Writable({ write(_chunk, _enc, done) { done(new Error('ENOSPC: simulated')); } });
    const result = await runRepairSequence(['KB-018', 'KB-025'], {
      logDir: dir, commandFor: fakeRunner(), openLog: failingLog, ...quiet,
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.failed?.reason).toMatch(/runner succeeded but its log failed: ENOSPC/);
    // Not interrupted mid-promotion; the next document never starts.
    expect(started()).toEqual(['KB-018']);
    expect(result.notStarted).toEqual(['KB-025']);
  });

  it('a flush failure at the end stops the sequence', async () => {
    const failingFlush = () => new Writable({
      write(_chunk, _enc, done) { done(); },
      final(done) { done(new Error('EIO: simulated flush failure')); },
    });
    const result = await runRepairSequence(['KB-018', 'KB-025'], {
      logDir: dir, commandFor: fakeRunner(), openLog: failingFlush, ...quiet,
    });
    expect(result.failed?.reason).toMatch(/log failed: EIO/);
    expect(started()).toEqual(['KB-018']);
  });
});

describe('arguments are refused before anything starts', () => {
  it.each([
    [[], /at least one source id/],
    [['KB-018', 'KB-018'], /more than once: KB-018/],
    [['../KB-018'], /malformed source id/],
    [['KB 018'], /malformed source id/],
  ])('%j', async (ids, reason) => {
    expect(validateSequence(ids)).toMatch(reason);
    const result = await runRepairSequence(ids, { logDir: dir, commandFor: fakeRunner(), ...quiet });
    expect(result.exitCode).toBe(2);
    expect(started()).toEqual([]);
  });

  it.each([
    [['KB-018']],
    [['--log-dir=', 'KB-018']],
    [['--log-dir=/tmp/x', '--execute', 'KB-018']],
  ])('main %j exits 2 without starting', async (argv) => {
    expect(await main(argv)).toBe(2);
    expect(started()).toEqual([]);
  });
});
