import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { parseParliamentParties } from '../lib/entities/connectors/parliament-parties';
import { sha256 } from '../lib/entities/discovery';
const base = '__tests__/fixtures/entity-appointment-proof/parliament-parties';
const raw = readFileSync(base+'.html','utf8');
const receipt = JSON.parse(readFileSync(base+'.meta.json','utf8'));
const now = Date.parse('2026-10-16T07:00:00Z');
describe('retained official party directory', () => {
  it('extracts real parties and explicit aliases without claiming registration numbers', () => {
    const result = parseParliamentParties(raw,receipt,now);
    expect(result.entries).toHaveLength(18);
    expect(result.entries.find(e=>e.name==='African National Congress')).toMatchObject({ state:'supported',aliases:['ANC'],authorityId:'website:anc1912.org.za' });
    expect(result.entries.find(e=>e.name==='ActionSA')).toMatchObject({state:'supported',aliases:[]});
    expect(result.publicationEligible).toBe(false);
  });
  it('defers the real mismatched BOSA website instead of linking it to ATM', () => {
    const result = parseParliamentParties(raw,receipt,now);
    expect(result.entries.find(e=>e.name==='Build One South Africa')).toMatchObject({state:'deferred',identityKey:null,reason:'inconsistent_website_evidence'});
    expect(result.entries.find(e=>e.name==='African Transformation Movement')?.state).toBe('supported');
  });
  it('rejects changed bytes, stale captures and wrong source URLs', () => {
    expect(()=>parseParliamentParties(raw+'x',receipt,now)).toThrow();
    expect(()=>parseParliamentParties(raw,receipt,now+8*86400000)).toThrow();
    expect(()=>parseParliamentParties(raw,{...receipt,sourceUrl:'https://example.test'},now)).toThrow();
  });
  it('defers both sides of website identity collisions', () => {
    const altered = raw.replaceAll('www.actionsa.org.za','www.anc1912.org.za');
    const result = parseParliamentParties(altered,{...receipt,sourceSha256:sha256(altered)},now);
    expect(result.entries.filter(e=>e.authorityId==='website:anc1912.org.za').every(e=>e.state==='deferred')).toBe(true);
  });
});
