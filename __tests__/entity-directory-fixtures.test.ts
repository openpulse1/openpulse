import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseParliamentMembers, validateCollection, PARLIAMENT_POLICY } from '@/lib/entities/connectors/parliament';
import { verifyRegister } from '@/lib/entities/discovery';

function loadFixture(filename: string): string {
  return readFileSync(resolve(__dirname, 'fixtures', 'entity-discovery', filename), 'utf-8');
}

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

const retrievedAt = '2026-10-12T08:00:00.000Z';
const ORIGINAL_CAPTURE_HASH = '938ccdf333cfed61954a5be83e7d865fad919a899d43a9c5a3609dd310498ec8';

describe('Parliament directory connector – fixture tests', () => {
  describe('original capture integrity', () => {
    it('preserves the original capture hash', () => {
      const raw = loadFixture('parliament-members-capture.html');
      expect(sha256(raw)).toBe(ORIGINAL_CAPTURE_HASH);
    });

    it('parses the original capture without error', () => {
      const raw = loadFixture('parliament-members-capture.html');
      const collection = parseParliamentMembers(raw, retrievedAt);
      expect(collection.snapshot.records).toHaveLength(449);
      expect(collection.snapshot.registerId).toBe('za-parliament-members');
      // Every record has null role – no appointment dates inferred
      for (const r of collection.snapshot.records) {
        expect(r.role).toBeNull();
      }
    });
  });

  describe('valid member record', () => {
    const raw = loadFixture('valid-member.html');

    it('retains source fields', () => {
      const collection = parseParliamentMembers(raw, retrievedAt);
      expect(collection.snapshot.records).toHaveLength(1);
      const r = collection.snapshot.records[0];
      expect(r.recordId).toBe('6067');
      expect(r.authorityId).toBe('6067');
      expect(r.name).toBe('Zelna Saira Abader');
      expect(r.type).toBe('person');
      expect(r.role).toBeNull();
      expect(r.recordText).toContain('6067');
      expect(r.recordText).toContain('Zelna Saira Abader');
      expect(r.recordText).toContain('party: MK');
      expect(r.recordText).toContain('province: Gauteng');
      expect(r.recordText).toContain('national: 0');
      expect(r.nameEvidence.text).toBe('Zelna Saira Abader');
      expect(r.authorityIdEvidence.text).toBe('6067');
    });

    it('produces a receipt with matching source hash', () => {
      const collection = parseParliamentMembers(raw, retrievedAt);
      expect(collection.receipt.sourceSha256).toBe(sha256(raw));
      expect(collection.receipt.registerId).toBe('za-parliament-members');
      expect(collection.receipt.revoked).toBe(false);
    });

    it('survives validateCollection round-trip', () => {
      const collection = parseParliamentMembers(raw, retrievedAt);
      const validated = validateCollection(collection);
      expect(validated.snapshot.records).toHaveLength(1);
    });
  });

  describe('same name, different IDs', () => {
    const raw = loadFixture('same-name-different-ids.html');

    it('creates two separate records, not one merged identity', () => {
      const collection = parseParliamentMembers(raw, retrievedAt);
      expect(collection.snapshot.records).toHaveLength(2);
      const names = collection.snapshot.records.map(r => r.name);
      expect(names).toEqual(['John Smith', 'John Smith']);
      const ids = collection.snapshot.records.map(r => r.recordId);
      expect(ids).toEqual(['1001', '2002']);
      // Different authority IDs confirm separate identities
      expect(collection.snapshot.records[0].authorityId).toBe('1001');
      expect(collection.snapshot.records[1].authorityId).toBe('2002');
      // Different source fields remain distinct
      expect(collection.snapshot.records[0].recordText).toContain('party: ANC');
      expect(collection.snapshot.records[1].recordText).toContain('party: DA');
      const decisions = verifyRegister(collection.snapshot, PARLIAMENT_POLICY, collection.receipt, [], Date.parse(retrievedAt));
      expect(decisions.every(decision => decision.state === 'verified')).toBe(true);
      expect(new Set(decisions.map(decision => decision.profile?.identityKey)).size).toBe(2);
    });
  });

  describe('duplicate IDs', () => {
    const raw = loadFixture('duplicate-ids.html');

    it('rejects duplicate IDs with REGISTER_COUNT_MISMATCH', () => {
      expect(() => parseParliamentMembers(raw, retrievedAt)).toThrow('REGISTER_COUNT_MISMATCH');
    });
  });

  describe('declared member count mismatch', () => {
    const raw = loadFixture('count-mismatch.html');

    it('rejects when member-count differs from actual records', () => {
      // member-count='5' but only 3 members in the JSON
      expect(() => parseParliamentMembers(raw, retrievedAt)).toThrow('REGISTER_COUNT_MISMATCH');
    });
  });

  describe('missing or malformed member data', () => {
    it('rejects members missing required fields', () => {
      const raw = loadFixture('missing-name.html');
      expect(() => parseParliamentMembers(raw, retrievedAt)).toThrow();
    });

    it('rejects when members attribute is absent', () => {
      const raw = loadFixture('missing-members-attr.html');
      expect(() => parseParliamentMembers(raw, retrievedAt)).toThrow();
    });

    it('rejects when group-details element is absent', () => {
      const raw = loadFixture('missing-group-details.html');
      expect(() => parseParliamentMembers(raw, retrievedAt)).toThrow('REGISTER_LAYOUT_CHANGED');
    });
  });

  describe('Unicode names', () => {
    const raw = loadFixture('unicode-names.html');

    it('preserves accented characters in member names', () => {
      const collection = parseParliamentMembers(raw, retrievedAt);
      expect(collection.snapshot.records).toHaveLength(3);
      const names = collection.snapshot.records.map(r => r.name);
      expect(names).toContain('Mich\u00e9le Odette Clarke');
      expect(names).toContain('Br\u00fcmelda Esserina Shoran-Rene\u00e9 Zuma');
      expect(names).toContain('D\u00e9sir\u00e9e Van Der Walt');
    });

    it('retains source fields for Unicode-named members', () => {
      const collection = parseParliamentMembers(raw, retrievedAt);
      for (const r of collection.snapshot.records) {
        expect(r.type).toBe('person');
        expect(r.role).toBeNull();
        expect(r.recordId).toBeTruthy();
        expect(r.nameEvidence.text).toBe(r.name);
        expect(Array.from(r.recordText).slice(r.nameEvidence.start, r.nameEvidence.end).join('')).toBe(r.name);
        expect(Array.from(r.recordText).slice(r.authorityIdEvidence.start, r.authorityIdEvidence.end).join('')).toBe(r.authorityId);
      }
    });
  });
});
