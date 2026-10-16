import { afterEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseParliamentMembers } from '@/lib/entities/connectors/parliament';
import { corpusSourceFor } from '@/lib/entities/corpus-discovery';
import { createObservation } from '@/lib/entities/observations';
import { sha256, stableJson } from '@/lib/entities/discovery';

const ROOT = resolve(__dirname, '..');
const SCRIPT = join(ROOT, 'scripts/prepare-entity-publication.ts');
const ARTIFACTS = ['catalog.jsonl', 'bindings.jsonl', 'connections.jsonl', 'deferrals.jsonl', 'manifest.json', 'publication.hash'];
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

function fixture(observationCount = 0) {
  const directory = mkdtempSync(join(tmpdir(), 'openpulse-publication-cli-'));
  directories.push(directory);
  const captures = join(directory, 'captures'); mkdirSync(captures);
  const raw = readFileSync(join(__dirname, 'fixtures/entity-publication/minimal-capture.html'), 'utf8');
  // This is a synthetic capture clock, never a receipt for the retained official capture.
  const retrievedAt = new Date(Date.now() - 3_600_000).toISOString();
  const collection = parseParliamentMembers(raw, retrievedAt);
  const metadata = { retrievedAt, sourceUrl: collection.receipt.sourceUrl, sourceSha256: collection.receipt.sourceSha256,
    snapshotSha256: collection.receipt.snapshotSha256, revoked: false };
  writeFileSync(join(captures, 'members.html'), raw);
  writeFileSync(join(captures, 'members.meta.json'), stableJson(metadata) + '\n');
  const entities = join(directory, 'entities.json'); writeFileSync(entities, '[]\n');
  const observations = join(directory, 'observations.jsonl');
  const sources = join(directory, 'sources.jsonl');
  const observed: ReturnType<typeof createObservation>[] = [];
  const records: unknown[] = [];
  for (let index = 1; index <= observationCount; index++) {
    const id = `aaaaaaaa-aaaa-4aaa-8aaa-${index.toString(16).padStart(12, '0')}`;
    const row = { id, source_url: 'https://example.org/source.pdf', published_at: retrievedAt,
      content: '🔥 Test Person One addressed Parliament in Gauteng.', page_start: 7, page_end: 8 };
    const source = corpusSourceFor('knowledge_chunks', row)!;
    observed.push(createObservation({ ...source, sourceRecordId: `${id}:0`, contentSha256: sha256(source.text),
      name: 'Test Person One', start: 2, end: 17, extractionVersion: 'synthetic-cli-observation-v1' }));
    records.push({ table: 'knowledge_chunks', row });
  }
  const jsonl = (rows: unknown[]) => rows.length ? rows.map(stableJson).join('\n') + '\n' : '';
  writeFileSync(observations, jsonl(observed)); writeFileSync(sources, jsonl(records));
  const out = join(directory, 'out');
  const args = ['prepare', '--captures', captures, '--entities', entities, '--observations', observations, '--sources', sources, '--out', out];
  return { directory, captures, entities, observations, sources, out, args, metadata };
}
function run(args: string[]) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 30_000, maxBuffer: 5 * 1024 * 1024 });
  return { status: result.status, error: result.error, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}
function checkpoint(out: string) { return JSON.parse(readFileSync(join(out, 'checkpoint.json'), 'utf8')); }
function resume(source: ReturnType<typeof fixture>, extra: string[] = []) {
  return run([...source.args, '--checkpoint', join(source.out, 'checkpoint.json'), ...extra]);
}
function bytes(out: string) { return Object.fromEntries(ARTIFACTS.map(file => [file, readFileSync(join(out, file), 'utf8')])); }
function replaceJsonl(path: string, mutate: (row: Record<string, unknown>) => void) {
  const rows = readFileSync(path, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  mutate(rows[0]); writeFileSync(path, rows.map(stableJson).join('\n') + '\n');
}

describe('publication CLI acceptance', { timeout: 30_000 }, () => {
  it('prepares real canonical proposals and bindings, then verifies the actual files and frozen inputs', () => {
    const source = fixture(3);
    const prepared = run(source.args); expect(prepared.status, prepared.stderr).toBe(0);
    for (const file of ARTIFACTS) expect(existsSync(join(source.out, file))).toBe(true);
    const manifest = JSON.parse(readFileSync(join(source.out, 'manifest.json'), 'utf8'));
    expect(manifest.outputs).toMatchObject({ catalogCount: 2, verifiedCount: 2, bindingCount: 2, connectionCount: 0,
      observationDeferralCount: 3, deferralCount: 3 });
    expect(manifest.expectedCanonicalState).toMatchObject({ plannedBindings: 2, proposedEntities: 2 });
    const verified = run(['verify', '--out', source.out]); expect(verified.status, verified.stderr).toBe(0);
    expect(JSON.parse(verified.stdout)).toMatchObject({ status: 'verified', clientPublicationEligible: false, productionWrites: 0 });
    expect(checkpoint(source.out).body.phase).toBe('complete');
  });

  it('completed replay does not rewrite any artifact and independent preparation has identical bytes', () => {
    const source = fixture(2); expect(run(source.args).status).toBe(0);
    const before = bytes(source.out); const saved = readFileSync(join(source.out, 'checkpoint.json'), 'utf8');
    const replay = resume(source); expect(replay.status, replay.stderr).toBe(0);
    expect(JSON.parse(replay.stdout).replay).toBe(true); expect(bytes(source.out)).toEqual(before);
    expect(readFileSync(join(source.out, 'checkpoint.json'), 'utf8')).toBe(saved);
    const independent = join(source.directory, 'independent');
    const args = [...source.args]; args[args.indexOf('--out') + 1] = independent;
    expect(run(args).status).toBe(0); expect(bytes(independent)).toEqual(before);
  });

  it('a bounded run stays incomplete, verifies as incomplete, then resumes the remaining records exactly once', () => {
    const source = fixture(3);
    const partial = run([...source.args, '--limit', '1']); expect(partial.status, partial.stderr).toBe(2);
    expect(checkpoint(source.out).body.nextObservation).toBe(1);
    expect(existsSync(join(source.out, 'manifest.json'))).toBe(false);
    const verification = run(['verify', '--out', source.out]); expect(verification.status).toBe(1);
    expect(verification.stderr).toContain('PUBLICATION_INCOMPLETE');
    const finished = resume(source, ['--offset', '1']); expect(finished.status, finished.stderr).toBe(0);
    const rows = readFileSync(join(source.out, 'deferrals.jsonl'), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    expect(rows.map(row => row.inputIndex)).toEqual([0, 1, 2]);
    expect(run(['verify', '--out', source.out]).status).toBe(0);
  });

  it('recovers a genuinely killed process and discards only uncheckpointed tails', async () => {
    const source = fixture(1500);
    let diagnostic = '';
    const killed = await new Promise<boolean>((ready, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', SCRIPT, ...source.args, '--batch-size', '10'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Checkpoint did not arrive')); }, 20_000);
      child.stderr.on('data', chunk => {
        diagnostic += chunk.toString();
        if (/CHECKPOINT 10\/1500/.test(diagnostic)) child.kill('SIGKILL');
      });
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', (_code, signal) => { clearTimeout(timer); ready(signal === 'SIGKILL'); });
    });
    expect(killed, diagnostic).toBe(true);
    const saved = checkpoint(source.out).body;
    expect(saved.nextObservation).toBeGreaterThanOrEqual(10); expect(saved.nextObservation).toBeLessThan(1500);
    appendFileSync(join(source.out, 'deferrals.jsonl'), 'uncheckpointed bytes');
    const finished = resume(source); expect(finished.status, finished.stderr).toBe(0);
    const independent = join(source.directory, 'independent');
    const args = [...source.args]; args[args.indexOf('--out') + 1] = independent;
    expect(run(args).status).toBe(0); expect(bytes(source.out)).toEqual(bytes(independent));
    expect(run(['verify', '--out', source.out]).status).toBe(0);
  }, 40_000);

  it.each(['canonical', 'observation', 'source', 'metadata'] as const)('rejects changed %s input on resume without modifying outputs', target => {
    const source = fixture(2); expect(run([...source.args, '--limit', '1']).status).toBe(2);
    const before = readFileSync(join(source.out, 'deferrals.jsonl'), 'utf8');
    if (target === 'canonical') writeFileSync(source.entities, '[{"id":"11111111-1111-4111-8111-111111111111","name":"Unrelated Person","type":"person"}]\n');
    if (target === 'observation') replaceJsonl(source.observations, row => { row.sourceUrl = 'https://example.org/changed.pdf'; });
    if (target === 'source') replaceJsonl(source.sources, record => { (record.row as Record<string, unknown>).content = 'Changed source body'; });
    if (target === 'metadata') writeFileSync(join(source.captures, 'members.meta.json'), stableJson({ ...source.metadata, revoked: true }) + '\n');
    const result = resume(source); expect(result.status).toBe(1); expect(result.stderr).toContain('CHECKPOINT_INPUT_CHANGED');
    expect(readFileSync(join(source.out, 'deferrals.jsonl'), 'utf8')).toBe(before);
  });

  it('rejects implementation changes, corrupt checkpoint hashes and modified checkpointed output', () => {
    const source = fixture(2); expect(run([...source.args, '--limit', '1']).status).toBe(2);
    const path = join(source.out, 'checkpoint.json'); const original = readFileSync(path, 'utf8');
    const changed = JSON.parse(original); changed.body.implementationSha256 = '0'.repeat(64); changed.sha256 = sha256(stableJson(changed.body));
    writeFileSync(path, stableJson(changed) + '\n');
    expect(resume(source).stderr).toContain('CHECKPOINT_IMPLEMENTATION_CHANGED');
    const corrupt = JSON.parse(original); corrupt.sha256 = '0'.repeat(64); writeFileSync(path, stableJson(corrupt) + '\n');
    expect(resume(source).stderr).toContain('CHECKPOINT_HASH_MISMATCH');
    writeFileSync(path, original);
    replaceJsonl(join(source.out, 'catalog.jsonl'), row => { row.name = 'Tampered Name'; });
    const result = resume(source); expect(result.status).toBe(1); expect(result.stderr).toContain('CHECKPOINT_OUTPUT_MISMATCH');
  });

  it('rejects same-count output changes, metadata-only manifest changes and missing empty files', () => {
    const source = fixture(0); expect(run(source.args).status).toBe(0); const original = bytes(source.out);
    replaceJsonl(join(source.out, 'catalog.jsonl'), row => { row.name = 'Tampered Name'; });
    const changed = run(['verify', '--out', source.out]); expect(changed.status).toBe(1); expect(changed.stderr).toContain('PUBLICATION_CONTENT_MISMATCH');
    writeFileSync(join(source.out, 'catalog.jsonl'), original['catalog.jsonl']);
    const manifest = JSON.parse(original['manifest.json']); manifest.inputs.canonicalEntitiesSha256 = '0'.repeat(64);
    writeFileSync(join(source.out, 'manifest.json'), stableJson(manifest) + '\n');
    expect(run(['verify', '--out', source.out]).stderr).toContain('PUBLICATION_HASH_MISMATCH');
    writeFileSync(join(source.out, 'manifest.json'), original['manifest.json']); unlinkSync(join(source.out, 'connections.jsonl'));
    expect(run(['verify', '--out', source.out]).status).toBe(1);
  });

  it('verify rechecks source files instead of accepting output whose frozen inputs have changed', () => {
    const source = fixture(2); expect(run(source.args).status).toBe(0);
    replaceJsonl(source.sources, record => { (record.row as Record<string, unknown>).page_start = 6; });
    const result = run(['verify', '--out', source.out]); expect(result.status).toBe(1); expect(result.stderr).toContain('PUBLICATION_INPUT_CHANGED');
  });

  it('rebuilds source proof even when altered claims and every checksum have been recomputed', () => {
    const source = fixture(); expect(run(source.args).status).toBe(0);
    const catalogPath = join(source.out, 'catalog.jsonl'); const bindingPath = join(source.out, 'bindings.jsonl');
    const forgedText = '100\nTest Person One\nparty: ALTERED\nprovince: Gauteng\nnational: 0';
    replaceJsonl(catalogPath, row => {
      const profile = row.profile as { evidence: { recordText: string } }; profile.evidence.recordText = forgedText;
    });
    replaceJsonl(bindingPath, row => { (row.evidence as { recordText: string }).recordText = forgedText; });
    const manifestPath = join(source.out, 'manifest.json'); const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    for (const file of ['catalog.jsonl', 'bindings.jsonl']) {
      const content = readFileSync(join(source.out, file), 'utf8');
      manifest.outputs.files[file] = { ...manifest.outputs.files[file], sha256: sha256(content), bytes: Buffer.byteLength(content) };
    }
    writeFileSync(manifestPath, stableJson(manifest) + '\n');
    const hash = sha256(stableJson({ manifest, artifacts: manifest.outputs.files }));
    writeFileSync(join(source.out, 'publication.hash'), hash + '\n');
    const saved = checkpoint(source.out); saved.body.files = manifest.outputs.files; saved.body.publicationHash = hash;
    saved.sha256 = sha256(stableJson(saved.body)); writeFileSync(join(source.out, 'checkpoint.json'), stableJson(saved) + '\n');
    const result = run(['verify', '--out', source.out]); expect(result.status).toBe(1); expect(result.stderr).toContain('PUBLICATION_PROOF_MISMATCH');
  });

  it('requires capture metadata and rejects receipt tampering instead of manufacturing freshness', () => {
    const source = fixture(); const path = join(source.captures, 'members.meta.json'); unlinkSync(path);
    const missing = run(source.args); expect(missing.status).toBe(1); expect(missing.stderr).toContain('CAPTURE_METADATA_REQUIRED');
    expect(existsSync(source.out)).toBe(false);
    writeFileSync(path, stableJson({ ...source.metadata, sourceSha256: '0'.repeat(64) }));
    const corrupt = run(source.args); expect(corrupt.status).toBe(1); expect(corrupt.stderr).toContain('CAPTURE_RECEIPT_MISMATCH');
  });

  it('stale captures retain accurate deferral counts and cannot verify as a fresh package', () => {
    const source = fixture(); const raw = readFileSync(join(source.captures, 'members.html'), 'utf8');
    const retrievedAt = '2020-01-01T00:00:00.000Z'; const collection = parseParliamentMembers(raw, retrievedAt);
    writeFileSync(join(source.captures, 'members.meta.json'), stableJson({ ...source.metadata, retrievedAt, snapshotSha256: collection.receipt.snapshotSha256 }));
    const result = run(source.args); expect(result.status, result.stderr).toBe(0);
    const manifest = JSON.parse(readFileSync(join(source.out, 'manifest.json'), 'utf8'));
    expect(manifest.outputs).toMatchObject({ catalogCount: 2, deferredCount: 2, deferralCount: 2, bindingCount: 0 });
    const verified = run(['verify', '--out', source.out]); expect(verified.status).toBe(1); expect(verified.stderr).toContain('PUBLICATION_EXPIRED');
  });

  it.each(['0', '-1', '2junk', '1.5', '50001'])('rejects invalid limit %s before writing output', limit => {
    const source = fixture(2); const result = run([...source.args, '--limit', limit]);
    expect(result.status).toBe(1); expect(result.stderr).toContain('INVALID_LIMIT'); expect(existsSync(source.out)).toBe(false);
  });
  it('rejects unaccounted offsets, unknown options, incomplete flags, clobbering and output symlinks', () => {
    const source = fixture(2);
    expect(run([...source.args, '--offset', '1']).stderr).toContain('OFFSET_REQUIRES_CHECKPOINT');
    expect(run([...source.args, '--unexpected', 'yes']).stderr).toContain('INVALID_CLI_OPTION');
    expect(run([...source.args, '--limit']).stderr).toContain('INVALID_CLI_OPTION');
    expect(run(source.args).status).toBe(0);
    expect(run(source.args).stderr).toContain('OUTPUT_EXISTS_RESUME_REQUIRED');
    const path = join(source.out, 'connections.jsonl'); unlinkSync(path); symlinkSync(source.entities, path);
    expect(run(['verify', '--out', source.out]).stderr).toContain('OUTPUT_FILE_NOT_REGULAR');
    expect(readFileSync(source.entities, 'utf8')).toBe('[]\n');
  });
});
