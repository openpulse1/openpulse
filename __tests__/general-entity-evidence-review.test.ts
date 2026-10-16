import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterAll, describe, it, expect } from 'vitest';
import { prepareGeneralEntityEvidence, genericSourceClaimExtractor, writeGeneralEntityPackage, verifyGeneralEntityEvidence,
  type SourceCapture, type SourcePolicy } from '../lib/entities/general-entity-evidence';
const dir = mkdtempSync(join(tmpdir(), 'general-review-'));
const now = Date.parse('2026-10-16T10:00:00Z');
let sequence = 0;
const policy: SourcePolicy = { namespace: 'test', authorityName: 'Synthetic authority', categories: ['company','geography','institution','political_party'],
  sourceUrlPattern: '^https://example\\.test/', maxSourceBytes: 10000, maxAgeDays: 30 };
function options(texts: string[]) {
  const inputs = texts.map(text => {
    const path = join(dir, 'source-' + sequence++); writeFileSync(path, text);
    const capture: SourceCapture = { namespace: 'test', sourceUrl: 'https://example.test/' + sequence,
      sourceSha256: createHash('sha256').update(text).digest('hex'), retrievedAt: '2026-10-16T00:00:00Z',
      httpStatus: 200, contentType: 'text/plain', byteCount: Buffer.byteLength(text), sourceText: text };
    return { capture, retainedPath: path };
  });
  return { inputs, policies: { test: policy }, extractors: { test: genericSourceClaimExtractor }, now };
}
const company = 'Official Name: Acme Mining\nRegistration No: 2024/123456/07\nEnterprise Type: Private Company';
afterAll(() => rmSync(dir,{recursive:true,force:true}));
describe('general entity independent review', () => {
  it('requires explicit local record fields instead of titles and unrelated keywords', () => {
    const pkg = prepareGeneralEntityEvidence(options(['<title>Acme News</title><p>Electoral Commission discusses a political party and Companies Act.</p>'])).package;
    expect(pkg.coverage.supported).toBe(0);
  });
  it('keeps geographic identity code separate from required boundary version', () => {
    const geo = 'Official Name: City of Example\nMunicipal Code: EX123\nGeographic Type: Metropolitan Municipality';
    expect(prepareGeneralEntityEvidence(options([geo])).package.coverage.supported).toBe(0);
    const identity = prepareGeneralEntityEvidence(options([geo+'\nMap Version: 2021-final'])).package.entries[0].identity!;
    expect(identity.authorityId).toBe('EX123'); expect(identity.externalId).toBe('EX123'); expect(identity.geographicVersion).toBe('2021-final');
  });
  it('requires registration identifiers for companies and parties', () => {
    expect(prepareGeneralEntityEvidence(options([company.replace('Registration No: 2024/123456/07\n','')])).package.coverage.supported).toBe(0);
    expect(prepareGeneralEntityEvidence(options(['Official Name: Example Party\nEntity Type: Registered Political Party\nRegistration No: P123'])).package.coverage.supported).toBe(1);
  });
  it('defers both same-name identities, preserving separate authority keys', () => {
    const pkg = prepareGeneralEntityEvidence(options([company, company.replace('123456','654321')])).package;
    expect(pkg.coverage.ambiguous).toBe(2); expect(pkg.coverage.supported).toBe(0);
    expect(new Set(pkg.entries.map(e=>e.identityKey)).size).toBe(2);
  });
  it('binds implementation bytes and detects claims changed with recomputed output', () => {
    const opt = options([company]); const pkg = prepareGeneralEntityEvidence(opt).package;
    expect(pkg.publicationEligible).toBe(false);
    const { packagePath } = writeGeneralEntityPackage(pkg,join(dir,'package'));
    expect(verifyGeneralEntityEvidence({...opt,packagePath}).valid).toBe(true);
    const altered = JSON.parse(readFileSync(packagePath,'utf8')); altered.implementation_sha256 = 'a'.repeat(64); writeFileSync(packagePath,JSON.stringify(altered));
    expect(verifyGeneralEntityEvidence({...opt,packagePath}).valid).toBe(false);
  });
  it('rejects future dates, redirects and changed source bytes', () => {
    const opt = options([company]); opt.inputs[0].capture.httpStatus = 302;
    expect(prepareGeneralEntityEvidence(opt).package.coverage.supported).toBe(0);
    opt.inputs[0].capture.httpStatus = 200; opt.inputs[0].capture.retrievedAt = '2027-01-01T00:00:00Z';
    expect(prepareGeneralEntityEvidence(opt).package.coverage.supported).toBe(0);
    opt.inputs[0].capture.retrievedAt = '2026-10-16T00:00:00Z'; writeFileSync(opt.inputs[0].retainedPath,company+' altered');
    expect(prepareGeneralEntityEvidence(opt).package.coverage.supported).toBe(0);
  });
  it('preserves Unicode spans', () => {
    const text = '🔥\n'+company.replace('Acme Mining','José Fūkîlé Mining');
    const identity = prepareGeneralEntityEvidence(options([text])).package.entries[0].identity!;
    for(const c of identity.claims) expect(Array.from(text).slice(c.span.start,c.span.end).join('')).toBe(c.span.text);
  });
});
