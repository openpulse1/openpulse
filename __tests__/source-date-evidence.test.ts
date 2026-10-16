import { describe, expect, it } from 'vitest';
import { resolveSourceDate, auditSourceDates, validSourceDay, dateEvidenceSchema, sha256, type SourceDateInput } from '@/lib/knowledge/source-date-evidence';
import { lookupReviewedSourceDate, verifySourceDateRegister } from '@/lib/knowledge/source-date-register';
import register from '@/lib/knowledge/source-date-register.json';
import rows from './fixtures/source-date/live-chunks.json';

const source = rows[0];
const input = (): SourceDateInput => ({ chunkId: source.id, sourceUrl: source.source_url,
  sourceSha256: source.source_provenance.original_sha256, chunkText: source.content,
  sourceProvenance: structuredClone(source.source_provenance), existingPublishedAt: null,
  pageStart: source.page_start, pageEnd: source.page_end });

describe('retained official publication proof', () => {
  it('resolves the unchanged live Part Four volume I, retaining a different release-source hash', () => {
    const result = resolveSourceDate(input());
    expect(result.publication_date_state).toBe('known');
    expect(result.publication_date).toBe('2022-04-29');
    expect(result.resolved_from?.source_text).toContain('The report is available on the Presidency website.');
    expect(result.resolved_from?.source_sha256).toBe(sha256(register.release.raw));
    expect(result.resolved_from?.source_sha256).not.toBe(source.source_provenance.original_sha256);
    expect(result.resolved_from?.source_url).toBe(register.release.sourceUrl);
    result.all_evidence.forEach(value => expect(dateEvidenceSchema.safeParse(value).success).toBe(true));
  });
  it('retains month precision and all described event dates without a fabricated first day', () => {
    const result = resolveSourceDate(input());
    expect(result.all_evidence.find(value => value.date_kind === 'upload_path_date')?.date_value).toBe('2024-03');
    expect(result.all_evidence.filter(value => value.date_kind === 'text_date').map(value => value.date_value))
      .toEqual(expect.arrayContaining(['2015-12-09', '2018-11-21', '2015-10-21', '2015-11-19']));
    expect(result.all_evidence.filter(value => value.date_kind === 'text_date').every(value => value.physical_page === null)).toBe(true);
    expect(result.all_evidence.some(value => value.date_value === '2024-03-01')).toBe(false);
  });
  it('audits four actual live rows as three supported dates and one still unresolved', () => {
    const before = JSON.stringify(rows);
    const result = auditSourceDates(rows);
    expect({ total: result.total, resolved: result.resolved, unresolved: result.unresolved, conflicts: result.conflicts })
      .toEqual({ total: 4, resolved: 3, unresolved: 1, conflicts: 0 });
    expect(result.results[2].publication_date).toBeNull();
    expect(JSON.stringify(rows)).toBe(before);
    expect(rows.every(row => row.published_at === null)).toBe(true);
  });
  it.each(['publication_date', 'original_sha256', 'chunk_sha256', 'source_url', 'page_start', 'original_pages'])('rejects a changed provenance field %s', field => {
    const args = input();
    const p = args.sourceProvenance as Record<string, unknown>;
    let changed: string | number = 'a'.repeat(64);
    if (typeof p[field] === 'number') changed = Number(p[field]) + 1;
    if (field === 'publication_date') changed = '2022-04-01';
    if (field === 'source_url') changed = 'https://untrusted.test/report.pdf';
    p[field] = changed;
    expect(resolveSourceDate(args).publication_date_state).not.toBe('known');
  });
  it.each(['text', 'sourceHash', 'page'])('rejects a changed input %s', field => {
    const args = input();
    if (field === 'text') args.chunkText += ' changed';
    if (field === 'sourceHash') args.sourceSha256 = 'b'.repeat(64);
    if (field === 'page') args.pageEnd = source.page_end + 1;
    expect(resolveSourceDate(args).publication_date_state).toBe('unknown');
  });
  it('does not treat a URL-plus-text hash as the original PDF hash', () => {
    const args = input(); args.sourceSha256 = sha256(args.sourceUrl + '|' + args.chunkText);
    expect(resolveSourceDate(args).publication_date_state).toBe('unknown');
  });
  it('withholds another document version even when its caller and provenance hashes agree', () => {
    const args = input(); const changedHash = 'b'.repeat(64);
    args.sourceSha256 = changedHash;
    (args.sourceProvenance as Record<string, unknown>).original_sha256 = changedHash;
    expect(resolveSourceDate(args).publication_date_state).toBe('unknown');
  });
  it.each(['https://untrusted.test/Judicial%20Commission%20of%20Inquiry%20into%20State%20Capture%20Report%20Part%204.pdf',
    'https://www.gov.za/Judicial%20Commission%20of%20Inquiry%20into%20State%20Capture%20Report.pdf',
    'https://www.gov.za/Report_Part%201.pdf', 'https://www.gov.za/Report_Part%205.pdf'])('does not resolve filename-only claims: %s', sourceUrl => {
    expect(resolveSourceDate({ sourceUrl, sourceSha256: 'a'.repeat(64) }).publication_date_state).toBe('unknown');
  });
  it('requires complete provenance instead of a caller-supplied known flag', () => {
    const args = input(); args.sourceProvenance = { publication_date: '2022-04-29', publication_date_state: 'known' };
    expect(resolveSourceDate(args).publication_date_state).toBe('unknown');
  });
  it.each(['2022-04-29', '2022-04', '2022'])('consistent recorded precision %s does not lose the verified date', existingPublishedAt => {
    expect(resolveSourceDate({ ...input(), existingPublishedAt }).publication_date).toBe('2022-04-29');
  });
  it.each(['2023-01-01', '2022-05', '2023'])('withholds contradicting stored date %s', existingPublishedAt => {
    const result = resolveSourceDate({ ...input(), existingPublishedAt });
    expect(result.publication_date_state).toBe('conflict'); expect(result.publication_date).toBeNull();
  });
  it('records a bare year without calling it a known day', () => {
    const result = resolveSourceDate({ sourceUrl: 'https://www.gov.za/report.pdf',
      sourceProvenance: { publication_date: '2022', publication_date_state: 'known' } });
    expect(result.publication_date_state).toBe('unknown'); expect(result.publication_date).toBeNull();
    expect(result.all_evidence[0].date_value).toBe('2022'); expect(result.all_evidence[0].date_precision).toBe('year');
  });
  it('returns independent copies of the internally reviewed register', () => {
    const record = lookupReviewedSourceDate(source.source_url, source.source_provenance.original_sha256)!;
    record.evidence.date_value = '2020-01-01';
    expect(resolveSourceDate(input()).publication_date).toBe('2022-04-29');
  });
  it('rejects altered release or catalogue bytes and a handover-only statement', () => {
    const changed = structuredClone(register); changed.release.raw += 'changed';
    expect(() => verifySourceDateRegister(changed)).toThrow('SOURCE_DATE_CAPTURE_MISMATCH');
    const handover = structuredClone(register);
    handover.release.raw = handover.release.raw.replace('The report is available on the Presidency website.', 'The report was handed over.');
    handover.release.sourceSha256 = sha256(handover.release.raw);
    expect(() => verifySourceDateRegister(handover)).toThrow('SOURCE_DATE_RELEASE_PROOF_REQUIRED');
    const broken = structuredClone(register); broken.catalog.raw = broken.catalog.raw.replace(register.document.sourceUrl, 'https://untrusted.test/report.pdf');
    broken.catalog.sourceSha256 = sha256(broken.catalog.raw);
    expect(() => verifySourceDateRegister(broken)).toThrow('SOURCE_DATE_CATALOG_LINK_REQUIRED');
  });
});

describe('calendar and bounded audit validation', () => {
  it.each(['2024-02-29', '2020-02-29', '2000-02-29'])('validates leap day %s', day => expect(validSourceDay(day)).toBe(true));
  it.each(['2023-02-29', '1900-02-29', '2022-13-01', '2022-00-01', '2022-02-31', '2022-04-29junk', '04/29/2022'])('rejects %s without crashing', value => {
    expect(validSourceDay(value)).toBe(false);
    expect(resolveSourceDate({ sourceUrl: 'https://www.gov.za/report.pdf', existingPublishedAt: value }).publication_date).toBeNull();
  });
  it('captures mixed-case text dates and a single exact physical page', () => {
    const result = resolveSourceDate({ sourceUrl: 'https://www.gov.za/report.pdf', chunkText: 'On 29 APRIL 2022.', pageStart: 42, pageEnd: 42 });
    expect(result.all_evidence[0]).toMatchObject({ date_value: '2022-04-29', physical_page: 42 });
    expect(result.publication_date_state).toBe('unknown');
  });
  it('does not guess slash dates or promote an event to publication', () => {
    const result = resolveSourceDate({ sourceUrl: 'https://www.gov.za/report.pdf', chunkText: 'Event: 04/29/2022. An event on 15 March 2019.' });
    expect(result.all_evidence.map(value => value.date_value)).toEqual(['2019-03-15']);
    expect(result.publication_date_state).toBe('unknown');
  });
  it('supports an empty batch and refuses oversized input', () => {
    expect(auditSourceDates([]).total).toBe(0);
    expect(() => auditSourceDates(Array.from({ length: 5001 }, () => rows[0]))).toThrow();
    expect(() => resolveSourceDate({ sourceUrl: source.source_url, chunkText: 'x'.repeat(1_000_001) })).toThrow();
  });
});
