import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import {
  parseAppointmentSource, validateAppointmentResult,
} from '@/lib/entities/connectors/official-appointments';

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

const FIXTURES = resolve(import.meta.dirname ?? __dirname, '..', '__tests__', 'fixtures', 'entity-appointments');
const RETRIEVED_AT = '2026-10-13T15:00:00.000+02:00';

function loadFixture(name: string): string {
  return readFileSync(resolve(FIXTURES, name), 'utf-8');
}

// ---- Real-source examples ----

describe('SAnews 2024 full cabinet announcement', () => {
  const html = loadFixture('sanews-cabinet-20240630.html');
  const sourceUrl = 'https://www.sanews.gov.za/south-africa/meet-sas-new-cabinet';

  it('parses the source metadata correctly', () => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    expect(result.source.publisherName).toBe('SAnews.gov.za');
    expect(result.source.publicationDate).toBe('Sunday, June 30, 2024');
    expect(result.source.contentType).toBe('announcement');
    expect(result.source.sourceSha256).toBe(sha256(html));
  });

  it('extracts minister and deputy minister records', () => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    expect(result.records.length).toBeGreaterThan(20); // Full cabinet
    expect(result.records.length).toBeGreaterThan(50); // ~60 ministers + deputies
    expect(result.deferrals).toHaveLength(0);
  });

  it('includes Enoch Godongwana as Minister of Finance', () => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    const finance = result.records.find((r) => r.position.includes('Finance') && r.positionType === 'minister');
    expect(finance).toBeDefined();
    expect(finance!.personName).toBe('Enoch Godongwana');
    expect(finance!.position).toBe('Minister of Finance');
  });

  it('includes Siviwe Gwarube as Minister of Basic Education', () => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    const edu = result.records.find((r) => r.position.includes('Basic Education') && r.positionType === 'minister');
    expect(edu).toBeDefined();
    expect(edu!.personName).toBe('Siviwe Gwarube');
  });

  it('includes John Steenhuisen as Minister of Agriculture', () => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    const agri = result.records.find((r) => r.position.includes('Agriculture') && r.positionType === 'minister');
    expect(agri).toBeDefined();
    expect(agri!.personName).toBe('John Steenhuisen');
  });

  it('does not substitute publication date for announcement date', () => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    for (const record of result.records.slice(0, 5)) {
      expect(record.announcementDate).toBeNull();
      expect(record.announcementDateEvidence).toBeNull();
    }
  });

  it('leaves effective date null with explicit evidence gap', () => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    for (const record of result.records.slice(0, 5)) {
      expect(record.effectiveDate).toBeNull();
      expect(record.effectiveDateEvidence).toBeNull();
      expect(record.deferralReason).toBe('IDENTITY_AND_EFFECTIVE_DATE_UNPROVEN');
    }
  });

  it('leaves departure date null (no evidence)', () => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    for (const record of result.records.slice(0, 5)) {
      expect(record.departureDate).toBeNull();
      expect(record.departureDateEvidence).toBeNull();
    }
  });

  it('preserves source URL and SHA256 on every record', () => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    for (const record of result.records) {
      expect(record.sourceUrl).toBe(sourceUrl);
      expect(record.sourceSha256).toBe(sha256(html));
    }
  });

  it('notes identity-linking gap on every record', () => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    for (const record of result.records) {
      expect(record.parliamentAuthorityId).toBeNull();
      expect(record.identityEvidence).toBeTruthy();
      expect(record.identityEvidence).toContain('insufficient');
    }
  });

  it('passes re-validation against original HTML', () => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    const error = validateAppointmentResult(result, html);
    expect(error).toBeNull();
  });
});

// ---- SAnews 2026 reshuffle with explicit constitutional references ----

describe('SAnews 2026 cabinet reshuffle', () => {
  const html = loadFixture('sanews-reshuffle-20260701.html');
  const sourceUrl = 'https://www.sanews.gov.za/south-africa/new-ministers-deputy-ministers-sworn-0';

  it('parses the source metadata correctly', () => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    expect(result.source.publisherName).toBe('SAnews.gov.za');
    expect(result.source.publicationDate).toBe('Wednesday, July 1, 2026');
    expect(result.source.contentType).toBe('swearing_in');
  });

  it('extracts individual appointment records from Section 91/93 statements', () => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    expect(result.records.length).toBeGreaterThanOrEqual(5);
    expect(result.deferrals).toHaveLength(0);
  });

  it('includes David Maynier as Minister of Forestry, Fisheries and the Environment', () => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    const maynier = result.records.find((r) => r.personName.includes('Maynier'));
    expect(maynier).toBeDefined();
    expect(maynier!.position).toBe('Minister of Forestry, Fisheries and the Environment');
    expect(maynier!.positionType).toBe('minister');
  });

  it('includes Dina Pule as Minister of Social Development', () => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    const pule = result.records.find((r) => r.personName.includes('Pule'));
    expect(pule).toBeDefined();
    expect(pule!.position).toContain('Social Development');
    expect(pule!.positionType).toBe('minister');
  });

  it('includes John Steenhuisen as Deputy Minister of Trade, Industry and Competition', () => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    const steenhuisen = result.records.find((r) => r.personName.includes('Steenhuisen'));
    expect(steenhuisen).toBeDefined();
    expect(steenhuisen!.position).toBe('Deputy Minister of Trade, Industry and Competition');
    expect(steenhuisen!.positionType).toBe('deputy_minister');
  });

  it('does not infer effective dates from a ceremony reference', () => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    for (const record of result.records.slice(0, 3)) {
      expect(record.effectiveDate).toBeNull();
      expect(record.effectiveDateEvidence).toBeNull();
    }
  });

  it('passes re-validation against original HTML', () => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    const error = validateAppointmentResult(result, html);
    expect(error).toBeNull();
  });
});

// ---- SAnews pre-swearing notice (no explicit dates) ----

describe('SAnews 2024 pre-swearing notice', () => {
  const html = loadFixture('sanews-swearing-announcement-20240701.html');
  const sourceUrl = 'https://www.sanews.gov.za/south-africa/deputy-president-ministers-and-deputies-be-sworn';

  it('defers a pre-swearing notice without claiming that a ceremony occurred', () => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    expect(result.source.contentType).toBe('other');
    expect(result.records).toHaveLength(0);
    expect(result.deferrals.map((entry) => entry.reason)).toEqual(['UNSUPPORTED_SOURCE_FORMAT']);
  });
});

// ---- Edge-case tests with synthetic HTML ----

describe('edge cases and validation', () => {
  it('rejects HTML exceeding 2 MB', () => {
    const huge = 'x'.repeat(2_100_000);
    const result = parseAppointmentSource(huge, 'https://test.test/page', RETRIEVED_AT);
    expect(result.records).toHaveLength(0);
    expect(result.deferrals).toHaveLength(1);
    expect(result.deferrals[0].reason).toBe('SOURCE_TOO_LARGE');
  });

  it('rejects invalid retrieval timestamps', () => {
    const html = '<html></html>';
    const result = parseAppointmentSource(html, 'https://test.test/page', 'not-a-date');
    expect(result.deferrals[0].reason).toBe('INVALID_RETRIEVAL_TIMESTAMP');
  });

  it('defers unknown source formats', () => {
    const html = '<html><body>No recognizable patterns here.</body></html>';
    const result = parseAppointmentSource(html, 'https://test.test/page', RETRIEVED_AT);
    expect(result.records).toHaveLength(0);
    expect(result.deferrals).toHaveLength(1);
    expect(result.deferrals[0].reason).toBe('UNSUPPORTED_SOURCE_FORMAT');
  });

  it('re-validates SHA256 mismatch', () => {
    const original = '<html><body>SAnews content</body></html>';
    const result = parseAppointmentSource(original, 'https://test.test/page', RETRIEVED_AT);
    const altered = '<html><body>Altered content</body></html>';
    expect(validateAppointmentResult(result, altered)).toBe('SOURCE_SHA256_MISMATCH');
  });

  it('rejects source text not found in the original', () => {
    const html = loadFixture('sanews-cabinet-20240630.html');
    const result = parseAppointmentSource(html, 'https://www.sanews.gov.za/south-africa/meet-sas-new-cabinet', RETRIEVED_AT);
    result.records[0].sourceText = 'No such appointment statement exists.';
    expect(validateAppointmentResult(result, html)).toBe('SOURCE_TEXT_NOT_FOUND');
  });

  it('distinguishes announcement dates from effective dates', () => {
    // Keep article publication metadata separate from appointment event dates.
    const cabinet = parseAppointmentSource(
      loadFixture('sanews-cabinet-20240630.html'),
      'https://www.sanews.gov.za/south-africa/meet-sas-new-cabinet',
      RETRIEVED_AT,
    );
    const firstCabinet = cabinet.records[0];
    expect(firstCabinet.announcementDate).toBeNull();
    expect(firstCabinet.effectiveDate).toBeNull();

    const reshuffle = parseAppointmentSource(
      loadFixture('sanews-reshuffle-20260701.html'),
      'https://www.sanews.gov.za/south-africa/new-ministers-deputy-ministers-sworn-0',
      RETRIEVED_AT,
    );
    const firstReshuffle = reshuffle.records[0];
    expect(firstReshuffle.announcementDate).toBeNull();
    expect(firstReshuffle.effectiveDate).toBeNull();
    // Neither publication metadata nor a weekday ceremony reference is an explicit effective date.
    expect(firstReshuffle.announcementDate).toBe(firstReshuffle.effectiveDate);
  });

  it('does not interpret missing departure date as continued tenure', () => {
    const html = loadFixture('sanews-cabinet-20240630.html');
    const result = parseAppointmentSource(html, 'https://www.sanews.gov.za/south-africa/meet-sas-new-cabinet', RETRIEVED_AT);
    for (const record of result.records) {
      expect(record.departureDate).toBeNull();
      expect(record.departureDateEvidence).toBeNull();
      // departureDateEvidence being null means we have NO evidence either way
    }
  });

  it('preserves exact source text for every record', () => {
    const html = loadFixture('sanews-reshuffle-20260701.html');
    const result = parseAppointmentSource(html, 'https://www.sanews.gov.za/south-africa/new-ministers-deputy-ministers-sworn-0', RETRIEVED_AT);
    for (const record of result.records) {
      expect(record.sourceText.length).toBeGreaterThan(20);
      // The source text must be findable in the original HTML
      expect(html).toContain(record.sourceText.slice(0, 80));
    }
  });

  it('normalizes title prefixes from names', () => {
    const html = loadFixture('sanews-cabinet-20240630.html');
    const result = parseAppointmentSource(html, 'https://www.sanews.gov.za/south-africa/meet-sas-new-cabinet', RETRIEVED_AT);
    // The 2024 cabinet list uses "Aaron Motsoaledi" (without "Pakishe" or "Dr").
    // But the SAnews site often includes "Dr" prefix in other contexts.
    // Check that the name exists and has no title prefix.
    const motsoaledi = result.records.find((r) => r.personName.includes('Motsoaledi'));
    expect(motsoaledi).toBeDefined();
    expect(motsoaledi!.personName).not.toContain('Dr');
    expect(motsoaledi!.personName).toBe('Aaron Motsoaledi');
  });
});

// ---- Parliament capture formats (no dates) produce correct deferrals ----

describe('Parliament captures without dates', () => {
  it('defers the ministers capture (unknown format, no dates)', () => {
    const html = loadFixture('ministers-capture.html');
    const result = parseAppointmentSource(html, 'https://www.parliament.gov.za/ministers', RETRIEVED_AT);
    // Parliament captures are not supported — no dates, no appointment statements
    expect(result.records).toHaveLength(0);
    expect(result.deferrals.length).toBeGreaterThan(0);
    const deferral = result.deferrals[0];
    expect(deferral.reason).toBe('UNSUPPORTED_SOURCE_FORMAT');
  });

  it('defers the deputy ministers capture (unknown format, no dates)', () => {
    const html = loadFixture('deputy-ministers-capture.html');
    const result = parseAppointmentSource(html, 'https://www.parliament.gov.za/deputy-ministers', RETRIEVED_AT);
    expect(result.records).toHaveLength(0);
    expect(result.deferrals.length).toBeGreaterThan(0);
  });
});


describe('independent source integrity regressions', () => {
  const sourceUrl = 'https://www.sanews.gov.za/south-africa/meet-sas-new-cabinet';
  const html = loadFixture('sanews-cabinet-20240630.html');
  it.each([
    ['personName', 'Invented Person'],
    ['position', 'Minister of Invented Portfolio'],
    ['effectiveDate', '2024-06-30'],
    ['announcementDate', '2024-06-30'],
    ['departureDate', '2030-01-01'],
    ['parliamentAuthorityId', '5377'],
    ['sourceSha256', 'a'.repeat(64)],
    ['sourceUrl', 'https://example.com/forged'],
    ['deferralReason', null],
  ])('rejects a modified %s claim', (field, value) => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    Object.assign(result.records[0], { [field]: value });
    expect(validateAppointmentResult(result, html)).toBe('SOURCE_DERIVATION_MISMATCH');
  });
  it('rejects evidence whose first 100 characters match but its remainder is fabricated', () => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    result.records[0].sourceText += ' fabricated evidence';
    expect(validateAppointmentResult(result, html)).toBe('SOURCE_TEXT_NOT_FOUND');
  });
  it('rejects omitted records', () => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    result.records.pop();
    expect(validateAppointmentResult(result, html)).toBe('SOURCE_DERIVATION_MISMATCH');
  });
  it('does not trust publisher text on another host', () => {
    const result = parseAppointmentSource(html, 'https://attacker.example/article', RETRIEVED_AT);
    expect(result.records).toHaveLength(0);
    expect(result.source.publisherName).toBe('Unknown');
  });
  it('retains complete exact source evidence', () => {
    const result = parseAppointmentSource(html, sourceUrl, RETRIEVED_AT);
    expect(result.records.length).toBeGreaterThan(0);
    for (const record of result.records) expect(html).toContain(record.sourceText);
  });
});
