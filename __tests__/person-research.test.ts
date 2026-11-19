import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { auditPersonResearch, type PersonResearchEntity, type PersonResearchSource } from '@/lib/entities/person-research';

const now = Date.parse('2026-10-16T20:00:00Z');
const uuid = '00000000-0000-4000-8000-000000000001';
const directories: string[] = [];
const hash = (raw: string | Buffer) => createHash('sha256').update(raw).digest('hex');
const jsonl = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : '');

// collectedAt defaults to the fixed clock above; a test that runs the CLI on the real clock passes
// a recent time, or the seven-day source age limit expires its fixture.
function fixture(collectedAt = '2026-10-16T18:00:00Z') {
  const directory = mkdtempSync(join(tmpdir(), 'person-research-'));
  directories.push(directory);
  const targetFile = join(directory, 'targets.json');
  writeFileSync(targetFile, JSON.stringify({ version: 1, expected_count: 1,
    targets: [{ canonical_id: uuid, canonical_name: 'Test Person', entity_type: 'person' }] }));
  const texts = ['Test Person is listed by Parliament as a representative.',
    'The official biography identifies Test Person in South Africa.',
    'The newspaper interviewed Test Person about public administration.'];
  const urls = ['https://www.parliament.gov.za/person-details/1234', 'https://www.gov.za/biography/test-person', 'https://news.example.org/profile'];
  const sources: PersonResearchSource[] = texts.map((text, index) => {
    const source_id = `source-${index}`, raw_path = `raw-${index}.html`, text_path = `text-${index}.txt`;
    const raw = `<html><body><p>${text}</p></body></html>`;
    writeFileSync(join(directory, raw_path), raw); writeFileSync(join(directory, text_path), text);
    return { source_id, requested_url: urls[index], final_url: urls[index], publisher: ['Parliament', 'Government', 'News'][index],
      editorial_group: ['Parliament', 'GCIS', 'Newspaper'][index], source_class: index < 2 ? 'official' : 'reputable_secondary',
      title: 'Test profile', collected_at: collectedAt, published_at: null, http_status: 200,
      content_type: 'text/html; charset=UTF-8', raw_path, raw_sha256: hash(raw), text_path, text_sha256: hash(text) };
  });
  const entities: PersonResearchEntity[] = [{ canonical_id: uuid, canonical_name: 'Test Person', disposition: 'supported',
    authority: { namespace: 'za-parliament-person', authority_id: '1234', profile_url: urls[0], source_id: 'source-0' },
    checks: sources.map((source, index) => ({ source_id: source.source_id, purpose: 'identity', passages: [{ quote: texts[index] }] })),
    claims: [{ kind: 'identity', value: 'Test Person', valid_from: null, valid_to: null, source_ids: ['source-0', 'source-1'] }], notes: [], gaps: [] }];
  function save() {
    writeFileSync(join(directory, 'entities.jsonl'), jsonl(entities));
    writeFileSync(join(directory, 'sources.jsonl'), jsonl(sources));
    writeFileSync(join(directory, 'REVIEW.md'), 'Research candidates awaiting review.\n');
    writeFileSync(join(directory, 'unresolved.jsonl'), jsonl(entities.filter(row => row.disposition !== 'supported')));
    const files = readdirSync(directory).filter(path => !['manifest.json', 'targets.json'].includes(path))
      .map(path => { const raw = readFileSync(join(directory, path)); return { path, sha256: hash(raw), bytes: raw.length }; });
    writeFileSync(join(directory, 'manifest.json'), JSON.stringify({ version: 'person-research-v1', target_file_sha256: hash(readFileSync(targetFile)),
      collected_at: collectedAt, target_count: 1, source_count: sources.length,
      counts: Object.fromEntries(['supported', 'ambiguous', 'unresolved'].map(state => [state, entities.filter(row => row.disposition === state).length])), files }));
  }
  function replaceSource(index: number, text: string, rawText = text) {
    const source = sources[index], raw = `<html><body><p>${rawText}</p></body></html>`;
    writeFileSync(join(directory, source.raw_path), raw); writeFileSync(join(directory, source.text_path), text);
    source.raw_sha256 = hash(raw); source.text_sha256 = hash(text);
  }
  save();
  return { directory, targetFile, sources, entities, save, replaceSource, audit: () => auditPersonResearch(directory, targetFile, now) };
}
afterEach(() => { directories.splice(0).forEach(directory => rmSync(directory, { recursive: true, force: true })); });

describe('retained person research batch', () => {
  it('preserves the existing ID, authority, evidence hashes and review boundary', () => {
    const f = fixture(), report = f.audit();
    expect(report.counts).toEqual({ targets: 1, readyForIdentityReview: 1, ambiguous: 0, needsEvidence: 0 });
    expect(report.entries[0]).toMatchObject({ canonicalId: uuid, state: 'ready_for_identity_review', sourceChecks: 3 });
    expect(report).toMatchObject({ clientPublicationEligible: false, productionWrites: 0, providerCalls: 0 });
    expect(report).not.toHaveProperty('role');
  });
  it('is deterministic with unchanged retained bytes', () => {
    const f = fixture(); expect(f.audit()).toEqual(f.audit());
  });
  it('rejects changed target bytes', () => {
    const f = fixture(); writeFileSync(f.targetFile, '{}'); expect(f.audit).toThrow('RESEARCH_TARGET_HASH_MISMATCH');
  });
  it('rejects omitted or duplicated targets', () => {
    const f = fixture(); f.entities.push(f.entities[0]); f.save(); expect(f.audit).toThrow('RESEARCH_ROW_COUNT_MISMATCH');
  });
  it('rejects a changed canonical name even when the package hashes were recomputed', () => {
    const f = fixture(); f.entities[0].canonical_name = 'Someone Else'; f.save(); expect(f.audit).toThrow('RESEARCH_CANONICAL_IDENTITY_CHANGED');
  });
  it('rejects modified response bytes', () => {
    const f = fixture(); writeFileSync(join(f.directory, f.sources[0].raw_path), 'tampered'); expect(f.audit).toThrow('RESEARCH_ARTIFACT_HASH_MISMATCH');
  });
  it('detects a forged text rendition against the actual retained HTML', () => {
    const f = fixture(); f.replaceSource(0, f.entities[0].checks[0].passages[0].quote, 'A different person is present.'); f.save();
    expect(f.audit().entries[0].reasons).toContain('quote_not_in_retained_response');
  });
  it('detects a quotation that is missing from the retained rendition', () => {
    const f = fixture(); f.entities[0].checks[0].passages[0].quote = 'Fabricated words about Test Person'; f.save();
    expect(f.audit().entries[0].reasons).toContain('quote_not_in_retained_text');
  });
  it('keeps evidence with two sources unresolved', () => {
    const f = fixture(); f.entities[0].checks.pop(); f.save();
    expect(f.audit().entries[0]).toMatchObject({ state: 'needs_evidence', reasons: expect.arrayContaining(['three_distinct_sources_required']) });
  });
  it('rejects counting the same check three times', () => {
    const f = fixture(); f.entities[0].checks = [f.entities[0].checks[0], f.entities[0].checks[0], f.entities[0].checks[0]]; f.save();
    expect(f.audit().entries[0].reasons).toContain('duplicate_check_source');
  });
  it('flags copied passages across different URLs for independence review', () => {
    const f = fixture(), quote = f.entities[0].checks[0].passages[0].quote;
    f.sources.forEach((_source, index) => { f.replaceSource(index, quote); f.entities[0].checks[index].passages[0].quote = quote; }); f.save();
    expect(f.audit().entries[0].reasons).toContain('repeated_passages_require_independence_review');
  });
  it('does not treat three pages of one publisher as independent corroboration', () => {
    const f = fixture(); f.sources.forEach((source, index) => {
      source.final_url = `https://www.parliament.gov.za/person-details/${1234 + index}`;
      source.requested_url = source.final_url; source.editorial_group = 'Parliament';
    }); f.save(); expect(f.audit().entries[0].reasons).toContain('independent_publisher_check_required');
  });
  it('rejects an invented Parliament ID', () => {
    const f = fixture(); f.entities[0].authority!.authority_id = '5678'; f.save();
    expect(f.audit().entries[0].reasons).toContain('parliament_authority_id_mismatch');
  });
  it('requires the actual authority profile response to be retained', () => {
    const f = fixture(); f.entities[0].authority!.profile_url = 'https://www.parliament.gov.za/person-details/5678'; f.save();
    expect(f.audit().entries[0].reasons).toContain('authority_profile_not_retained');
  });
  it('does not trust a caller labeling an arbitrary site official', () => {
    const f = fixture(); f.sources[1].final_url = 'https://forged.example.org/person'; f.save();
    expect(f.audit().entries[0].reasons).toContain('official_publisher_requires_policy');
  });
  it('flags stale and future collection receipts', () => {
    const f = fixture(); f.sources[1].collected_at = '2026-01-01T00:00:00Z'; f.sources[2].collected_at = '2026-10-17T00:00:00Z'; f.save();
    expect(f.audit().entries[0].reasons).toContain('source_collection_stale_or_future');
  });
  it('requires named claims to be supported by the cited passages', () => {
    const f = fixture(); f.entities[0].claims.push({ kind: 'office', value: 'Minister of Everything', valid_from: null, valid_to: null, source_ids: ['source-0'] }); f.save();
    expect(f.audit().entries[0].reasons).toContain('claim_value_not_in_cited_passage');
  });
  it('recognizes an explicit natural-language effective date without confusing it with announcement date', () => {
    const f = fixture(), quote = 'Test Person was announced on 30 June 2024 and appointed from 3 July 2024.';
    f.replaceSource(1, quote); f.entities[0].checks[1].passages[0].quote = quote;
    f.entities[0].claims.push({ kind: 'effective_start', value: '2024-07-03', valid_from: '2024-07-03', valid_to: null, source_ids: ['source-1'] }); f.save();
    expect(f.audit().entries[0].state).toBe('ready_for_identity_review');
    expect(f.audit()).not.toHaveProperty('role');
  });
  it('rejects an impossible calendar date', () => {
    const f = fixture(); f.entities[0].claims[0].valid_from = '2026-02-30'; f.save(); expect(f.audit).toThrow();
  });
  it('does not invent a departure or require one to research stable identity', () => {
    const f = fixture(); f.entities[0].gaps = ['No departure date found; no continued-tenure claim.']; f.save();
    expect(f.audit().entries[0]).toMatchObject({ state: 'ready_for_identity_review', reviewNotes: f.entities[0].gaps });
  });
  it('preserves ambiguous and unresolved dispositions', () => {
    const f = fixture(); f.entities[0].disposition = 'ambiguous'; f.save(); expect(f.audit().entries[0].state).toBe('ambiguous');
    f.entities[0].disposition = 'unresolved'; f.save(); expect(f.audit().entries[0].state).toBe('needs_evidence');
  });
  it('rejects missing unresolved rows', () => {
    const f = fixture(); f.entities[0].disposition = 'unresolved'; f.save();
    writeFileSync(join(f.directory, 'unresolved.jsonl'), '');
    const path = join(f.directory, 'manifest.json'), manifest = JSON.parse(readFileSync(path, 'utf8'));
    const file = manifest.files.find((entry: {path: string}) => entry.path === 'unresolved.jsonl'); file.sha256 = hash(''); file.bytes = 0;
    writeFileSync(path, JSON.stringify(manifest)); expect(f.audit).toThrow('RESEARCH_UNRESOLVED_COVERAGE_MISMATCH');
  });
  it('rejects traversal before reading the referenced artifact', () => {
    const f = fixture(), path = join(f.directory, 'manifest.json'), manifest = JSON.parse(readFileSync(path, 'utf8'));
    manifest.files[0].path = '../outside'; writeFileSync(path, JSON.stringify(manifest));
    expect(f.audit).toThrow('RESEARCH_ARTIFACT_PATH_REJECTED');
  });
  it('rejects symlinked artifacts', () => {
    const f = fixture(), path = join(f.directory, 'raw-0.html'); rmSync(path); symlinkSync(f.targetFile, path);
    expect(f.audit).toThrow('RESEARCH_ARTIFACT_SYMLINK_REJECTED');
  });
  it('requires reviewed binary extraction instead of trusting a supplied text file', () => {
    const f = fixture(); f.sources[0].content_type = 'application/pdf'; f.save();
    expect(f.audit().entries[0].reasons).toContain('source_format_requires_reviewed_extractor');
  });
  it('preserves Unicode names and quoted text', () => {
    const f = fixture(), target = JSON.parse(readFileSync(f.targetFile, 'utf8'));
    target.targets[0].canonical_name = 'José O’Sullivan'; writeFileSync(f.targetFile, JSON.stringify(target));
    f.entities[0].canonical_name = 'José O’Sullivan'; f.entities[0].claims[0].value = 'José O’Sullivan';
    f.entities[0].checks.forEach((check, index) => {
      const quote = `José O’Sullivan ${['represents a constituency.', 'is profiled by Government.', 'gave a newspaper interview.'][index]}`;
      check.passages[0].quote = quote; f.replaceSource(index, quote);
    }); f.save(); expect(f.audit().entries[0].state).toBe('ready_for_identity_review');
  });
  it('accepts a civic organisation profile as research evidence without government employment', () => {
    const f = fixture();
    f.sources[0].source_class = 'organization_primary'; f.sources[0].final_url = 'https://civic.example.org/people/test-person';
    f.sources[0].requested_url = f.sources[0].final_url; f.sources[0].editorial_group = 'Civic organisation';
    f.entities[0].authority = { namespace: 'source-profile', authority_id: f.sources[0].final_url, profile_url: f.sources[0].final_url, source_id: f.sources[0].source_id };
    f.save(); expect(f.audit().entries[0].state).toBe('ready_for_identity_review');
  });
  it('can review a newly discovered person without a canonical UUID or official identifier', () => {
    const f = fixture(), candidate = hash('a research surface, not an identity');
    const target = JSON.parse(readFileSync(f.targetFile, 'utf8'));
    target.targets[0].canonical_id = null; target.targets[0].candidate_id = candidate; writeFileSync(f.targetFile, JSON.stringify(target));
    f.entities[0].canonical_id = null; f.entities[0].candidate_id = candidate; f.entities[0].authority = null;
    f.save(); expect(f.audit().entries[0]).toMatchObject({ canonicalId: null, candidateId: candidate, state: 'ready_for_identity_review' });
    expect(f.audit().clientPublicationEligible).toBe(false);
  });
  it('retains court evidence without converting it into a criminal classification', () => {
    const f = fixture(); f.entities[0].authority = null; f.sources[0].source_class = 'court_record';
    f.sources[0].final_url = 'https://judgments.example.org/case/123'; f.sources[0].requested_url = f.sources[0].final_url;
    f.save(); const report = f.audit();
    expect(report.entries[0].state).toBe('ready_for_identity_review'); expect(report.entries[0]).not.toHaveProperty('legalStatus');
  });
  it('allows three independent reporting checks when no primary profile exists', () => {
    const f = fixture(); f.entities[0].authority = null;
    f.sources.forEach((source, index) => {
      source.source_class = 'reputable_secondary'; source.final_url = `https://news-${index}.example.org/profile`;
      source.requested_url = source.final_url; source.editorial_group = `Editorial publisher ${index}`;
    }); f.save(); expect(f.audit().entries[0].state).toBe('ready_for_identity_review');
  });
  it('runs the real offline CLI without database credentials or provider calls', () => {
    const f = fixture(new Date(Date.now() - 3_600_000).toISOString()), out = join(f.directory, 'audit.json');
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/audit-person-research.ts', '--dir', f.directory, '--targets', f.targetFile, '--out', out],
      { cwd: process.cwd(), env: { PATH: process.env.PATH, NODE_ENV: 'test' }, encoding: 'utf8', timeout: 20_000 });
    expect(result.stderr).toBe(''); expect(result.status).toBe(0);
    expect(JSON.parse(readFileSync(out, 'utf8')).counts.readyForIdentityReview).toBe(1);
  });
});
