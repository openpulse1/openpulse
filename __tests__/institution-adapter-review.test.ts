import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { allocateMention, sha256, type PassageMention } from '@/lib/entities/discovery';
import { loadInstitutionIdentities, allocateInstitutionMention, findInstitutionQueryIdentities, type InstitutionIdentity } from '@/lib/entities/institution-adapter';
import { prepareReconciliation, writeReconciliationPackage, reconciliationHash } from '@/lib/entities/non-parliament-evidence';
const base = resolve('__tests__/fixtures/non-parliament-v2');
const census = join(base, 'canonical-entities.json'), manifest = join(base, 'captures.json');
const now = Date.parse('2026-10-15T08:00:00Z');
const dir = mkdtempSync(join(tmpdir(), 'institution-adapter-'));
const file = join(dir, 'package.json');
let identities: readonly InstitutionIdentity[];
beforeAll(() => { writeReconciliationPackage(prepareReconciliation(census, manifest, now), file); identities = loadInstitutionIdentities(file, census, manifest, now); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));
function mention(text: string, name: string): PassageMention {
  const start = Array.from(text.slice(0, text.indexOf(name))).length;
  return { text, contentSha256: sha256(text), name: { start, end: start + Array.from(name).length, text: name },
    context: { start: 0, end: Array.from(text).length }, publishedAt: '2026-10-14T00:00:00Z' };
}
describe('source-verified institution adapter', () => {
  it('issues three immutable source-derived candidates without claiming canonical publication', () => {
    expect(identities).toHaveLength(3);
    for (const identity of identities) { expect(Object.isFrozen(identity)).toBe(true); expect(Object.isFrozen(identity.aliases)).toBe(true); expect(identity.expectedCanonicalFingerprint).toMatch(/^[a-f0-9]{64}$/); }
  });
  it.each(['NPA', 'IPID', 'Hawks'])('recognizes approved query alias %s', alias => {
    const identity = identities.find(item => item.aliases.includes(alias))!;
    expect(findInstitutionQueryIdentities(identities, `Tell me about ${alias}`, now)).toEqual([identity.identityKey]);
  });
  it.each(['Zuma', 'DPCI', 'FINANCED', 'NPAX'])('does not invent identity for %s', query => {
    expect(findInstitutionQueryIdentities(identities, query, now)).toEqual([]);
  });
  it('separates both institutions in a comparison', () => expect(findInstitutionQueryIdentities(identities, 'Compare NPA and IPID', now)).toHaveLength(2));
  it('accepts ordinary institutional speech with locally expanded alias', () => {
    const text = 'The National Prosecuting Authority released a report. NPA said the investigation continues.';
    expect(allocateInstitutionMention(identities, mention(text, 'NPA'), now).state).toBe('allocated');
  });
  it('accepts Unicode code-point spans', () => {
    const text = '🔥 National Prosecuting Authority reported findings.';
    expect(allocateInstitutionMention(identities, mention(text, 'National Prosecuting Authority'), now).state).toBe('allocated');
  });
  it('defers ambiguous ordinary Hawks mention without local expansion', () => {
    expect(allocateInstitutionMention(identities, mention('Hawks flew overhead.', 'Hawks'), now).state).toBe('deferred');
  });
  it('rejects forged name spans', () => {
    const input = mention('National Prosecuting Authority report', 'National Prosecuting Authority'); input.name.end = 1;
    expect(allocateInstitutionMention(identities, input, now).state).toBe('deferred');
  });
  it('rejects embedded full names', () => {
    const input = mention('xNational Prosecuting Authorityx', 'National Prosecuting Authority');
    expect(allocateInstitutionMention(identities, input, now).state).toBe('deferred');
  });
  it('rejects a different organization containing the official name', () => {
    const input = mention('National Prosecuting Authority Foundation opened.', 'National Prosecuting Authority');
    expect(allocateInstitutionMention(identities, input, now).state).toBe('deferred');
  });
  it('rejects future source passages', () => {
    const input = mention('National Prosecuting Authority report', 'National Prosecuting Authority'); input.publishedAt = '2099-01-01T00:00:00Z';
    expect(allocateInstitutionMention(identities, input, now).state).toBe('deferred');
  });
  it('rejects expired candidates at allocation and query time', () => {
    const future = now + 8 * 86400000;
    expect(findInstitutionQueryIdentities(identities, 'NPA', future)).toEqual([]);
    expect(allocateInstitutionMention(identities, mention('National Prosecuting Authority report', 'National Prosecuting Authority'), future).state).toBe('deferred');
  });
  it('rejects caller-created identity copies even with unchanged fields', () => {
    const copies = structuredClone(identities);
    expect(findInstitutionQueryIdentities(copies, 'NPA', now)).toEqual([]);
    expect(allocateInstitutionMention(copies, mention('National Prosecuting Authority report', 'National Prosecuting Authority'), now).state).toBe('deferred');
  });
  it('rejects rehashed invented aliases by re-extracting the retained source', () => {
    const pkg = JSON.parse(readFileSync(file, 'utf8'));
    pkg.sources.find((source: { key: string }) => source.key === 'npa-about').extraction.aliases.push('Invented Authority');
    pkg.package_sha256 = reconciliationHash(pkg);
    const forged = join(dir, 'forged.json'); writeReconciliationPackage(pkg, forged);
    expect(() => loadInstitutionIdentities(forged, census, manifest, now)).toThrow('SOURCE_DERIVED_PACKAGE_MISMATCH');
  });
  it('rejects replaced package bytes before projection', () => {
    const forged = join(dir, 'bytes.json'); writeFileSync(forged, '{}'); writeFileSync(forged + '.sha256', 'invalid');
    expect(() => loadInstitutionIdentities(forged, census, manifest, now)).toThrow('INSTITUTION_PACKAGE_INVALID');
  });
  it('preserves the undated person guard in the shared allocator', () => {
    expect(allocateMention([{ identityKey: 'a'.repeat(64), existingEntityId: null, name: 'John Smith', type: 'person', role: null,
      evidence: { sourceUrl: 'https://example.test', sourceSha256: 'a'.repeat(64), snapshotSha256: 'a'.repeat(64), recordId: '1', asOf: new Date(now).toISOString(), recordText: 'John Smith' },
      expiresAt: '2026-10-20T00:00:00Z' }], mention('John Smith said hello.', 'John Smith'), now).state).toBe('deferred');
  });
});
