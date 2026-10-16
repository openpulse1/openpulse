import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { sha256 } from '../lib/entities/discovery';
import { prepareOrganizationArchive, verifyOrganizationArchive, type OrganizationCapture } from '../lib/entities/organization-source';
import { loadArchivedOrganizationIdentities, findInstitutionQueryIdentities,allocateInstitutionMention } from '../lib/entities/institution-adapter';
const now = Date.parse('2026-10-16T07:00:00Z');
const base = '__tests__/fixtures/entity-appointment-proof/parliament-parties';
const party: OrganizationCapture = { kind: 'parliament_parties', ...JSON.parse(readFileSync(base + '.meta.json', 'utf8')), raw: readFileSync(base + '.html', 'utf8') };
const census = JSON.parse(readFileSync('__tests__/fixtures/non-parliament-v2/canonical-entities.json', 'utf8'));
const raw = 'Official Name: Example Mining Ltd\nRegistration No: 2024/123456/07\nEnterprise Type: Private Company';
const company: OrganizationCapture = { kind: 'cipc_record', sourceUrl: 'https://www.cipc.co.za/fixture-record', sourceSha256: sha256(raw), raw, retrievedAt: '2026-10-16T00:00:00Z' };
describe('source-specific organization reconciliation', () => {
    it('preserves full-name party rows and defers a name variant instead of creating a duplicate', () => {
        const result = prepareOrganizationArchive([party], census, now);
        expect(result.identities.find(e => e.name === 'Democratic Alliance')?.canonicalId).toBe('61bf3875-18bb-43d8-b9a6-ec68bbd488b5');
        expect(result.identities.some(e => e.name === 'uMkhonto weSizwe')).toBe(false);
        expect(result.deferrals.find(e => e.name === 'uMkhonto weSizwe')?.reason).toBe('canonical_authority_requires_resolution');
    });
    it('keeps ordinary lower-case words distinct from short official acronyms', () => {
        const identities = loadArchivedOrganizationIdentities(prepareOrganizationArchive([party], census, now), now);
        expect(findInstitutionQueryIdentities(identities, 'How does good governance work?', now)).toEqual([]);
        expect(findInstitutionQueryIdentities(identities, 'What did GOOD promise?', now)).toHaveLength(1);
        expect(findInstitutionQueryIdentities(identities, 'What did DA promise?', now)).toHaveLength(1);
    });
    it('requires a company registration match for existing canonical names', () => {
        const canonical = { id: '70000000-0000-4000-8000-000000000001', name: 'Example Mining Ltd', type: 'company', metadata: {} };
        expect(prepareOrganizationArchive([company], [canonical], now).identities).toHaveLength(0);
        expect(prepareOrganizationArchive([company], [{ ...canonical, metadata: { registrationNumber: '2024/123456/07' } }], now).identities).toHaveLength(1);
    });
    it('rejects an unapproved source, rehashed false claims, altered bytes and expired captures', () => {
        expect(() => prepareOrganizationArchive([{ ...company, sourceUrl: 'https://example.test' }], [], now)).toThrow();
        expect(() => prepareOrganizationArchive([{ ...company, raw: raw + 'x' }], [], now)).toThrow();
        expect(() => prepareOrganizationArchive([company], [], now + 8 * 86400000)).toThrow();
        const archive = prepareOrganizationArchive([company], [], now);
        archive.identities[0].name = 'Invented';
        expect(() => verifyOrganizationArchive(archive, now)).toThrow();
    });
    it('rejects changed geographic versions during canonical matching', () => {
        const text = 'Official Name: Example Municipality\nMunicipal Code: EX123\nGeographic Type: Local Municipality\nMap Version: 2026-final';
        const capture: OrganizationCapture = { ...company, kind: 'mdb_record', sourceUrl: 'https://www.demarcation.org.za/fixture', raw: text, sourceSha256: sha256(text) };
        const canonical = { id: '70000000-0000-4000-8000-000000000001', name: 'Example Municipality', type: 'context', metadata: { geographicCode: 'EX123', boundaryVersion: '2021-final' } };
        expect(prepareOrganizationArchive([capture], [canonical], now).identities).toHaveLength(0);
    });
    it('binds geographic versions into identity and requires both code and version in a passage',()=>{
        const geo=(version:string):OrganizationCapture=>{
            const text=`Official Name: Example Municipality\nMunicipal Code: EX123\nGeographic Type: Local Municipality\nMap Version: ${version}`;
            return {...company,kind:'mdb_record',sourceUrl:'https://www.demarcation.org.za/fixture',raw:text,sourceSha256:sha256(text)};
        };
        const current=prepareOrganizationArchive([geo('2026-final')],[],now),old=prepareOrganizationArchive([geo('2021-final')],[],now);
        expect(current.identities[0].identityKey).not.toBe(old.identities[0].identityKey);
        const linked={id:current.identities[0].canonicalId,name:'Example Municipality',type:'context',metadata:{authorityKeys:[current.identities[0].identityKey],geographicCode:'EX123',boundaryVersion:'2026-final'}};
        expect(prepareOrganizationArchive([geo('2021-final')],[linked],now).identities).toHaveLength(0);
        const identities=loadArchivedOrganizationIdentities(current,now);
        const allocate=(text:string)=>allocateInstitutionMention(identities,{text,contentSha256:sha256(text),name:{text:'Example Municipality',start:0,end:'Example Municipality'.length},
            context:{start:0,end:Array.from(text).length},publishedAt:'2026-10-15T00:00:00Z'},now);
        expect(allocate('Example Municipality reported water outages.').state).toBe('deferred');
        expect(allocate('Example Municipality EX123 with boundary 2021-final.').state).toBe('deferred');
        expect(allocate('Example Municipality EX123 with boundary 2026-final.').state).toBe('allocated');
    });
    it('does not collapse conflicting records with the same authority identifier', () => {
        const altered = raw.replace('Example Mining Ltd', 'Different Company');
        expect(() => prepareOrganizationArchive([company, { ...company, raw: altered, sourceSha256: sha256(altered) }], [], now)).toThrow('CONFLICTING_ORGANIZATION_IDENTITY');
    });
    it('keeps immutable reconstruction independent of later caller mutation', () => {
        const archive = prepareOrganizationArchive([company], [], now), verified = verifyOrganizationArchive(archive, now);
        archive.identities[0].name = 'Changed';
        expect(verified.identities[0].name).toBe('Example Mining Ltd');
        expect(Object.isFrozen(verified.identities[0])).toBe(true);
    });
});
