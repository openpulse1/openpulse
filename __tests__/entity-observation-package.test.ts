import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareEntityObservations } from '@/scripts/prepare-entity-observations';
import { sha256 } from '@/lib/entities/discovery';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'entity-observation-test-'));
  roots.push(root);
  const text = '😀 Lindiwe Mokoena spoke.';
  const row = { id: 'a'.repeat(64), source_identity: 'report', source_url: 'https://example.org/report',
    source_sha256: 'b'.repeat(64), content_sha256: sha256(text), text, page_start: 1, page_end: 1,
    publication_date: '2026-10-11', scopes: [[0, Array.from(text).length]],
    observations: [{ decision: 'unresolved_surface_form', text: 'Lindiwe Mokoena', start_char: 2, end_char: 17 }] };
  const write = async (rows = [row]) => {
    const passages = rows.map(item => JSON.stringify(item)).join('\n') + '\n';
    await writeFile(join(root, 'passages.jsonl'), passages);
    const report = JSON.stringify({ version: 'entity_allocation_trial_v1', status: 'complete',
      implementation_sha256: 'c'.repeat(64), output_sha256: { 'passages.jsonl': sha256(passages) }, sampled_passages: rows.length });
    await writeFile(join(root, 'report.json'), report);
    return sha256(report);
  };
  return { root, row, write };
}

describe('trial to internal staging package', () => {
  it('retains exact source evidence and produces no client-visible records', async () => {
    const { root, write } = await fixture();
    const manifest = await prepareEntityObservations(root, await write(), join(root, 'out'));
    expect(manifest).toMatchObject({ distinctObservations: 1, clientPublicationEligible: false, productionWrites: 0 });
    const stored = JSON.parse((await readFile(join(root, 'out/observations.jsonl'), 'utf8')).trim());
    expect(stored).toMatchObject({ sourceRecordId: 'a'.repeat(64), clientVisible: false, state: 'unresolved',
      publishedAt: '2026-10-11T00:00:00.000Z', start: 2, end: 17 });
  });
  it('preserves repeated printed content in separate source records', async () => {
    const { root, row, write } = await fixture();
    const hash = await write([row, { ...row, id: 'd'.repeat(64), page_start: 2, page_end: 2 }]);
    const manifest = await prepareEntityObservations(root, hash, join(root, 'out'));
    expect(manifest.distinctObservations).toBe(2);
  });
  it('does not stage clear existing links or place references as new discoveries', async () => {
    const { root, row, write } = await fixture();
    row.observations[0].decision = 'existing_identity_match_proposal';
    const manifest = await prepareEntityObservations(root, await write(), join(root, 'out'));
    expect(manifest.distinctObservations).toBe(0);
  });
  it('refuses changed input before creating output', async () => {
    const { root, write } = await fixture();
    const hash = await write();
    await writeFile(join(root, 'passages.jsonl'), 'changed');
    await expect(prepareEntityObservations(root, hash, join(root, 'out'))).rejects.toThrow('TRIAL_PASSAGE_BINDING');
    await expect(access(join(root, 'out'))).rejects.toThrow();
  });
  it('refuses incorrect spans even when file hashes are rebound', async () => {
    const { root, row, write } = await fixture();
    row.observations[0].end_char = 16;
    await expect(prepareEntityObservations(root, await write(), join(root, 'out'))).rejects.toThrow('OBSERVATION_EVIDENCE_MISMATCH');
  });
  it('does not overwrite an existing package', async () => {
    const { root, write } = await fixture();
    const hash = await write();
    await prepareEntityObservations(root, hash, join(root, 'out'));
    await expect(prepareEntityObservations(root, hash, join(root, 'out'))).rejects.toThrow('EEXIST');
  });
});
