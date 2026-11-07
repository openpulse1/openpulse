import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const source = vi.hoisted(() => ({ text: '', pageCount: 1 }));
vi.mock('@/lib/knowledge/parse-pdf', () => ({ parsePDF: async () => source }));
import { assessExtractionQuality, prepareDocument, type RegisterRow } from '@/scripts/ingest-canonical-documents';

const ruling = `15 JULY 2026 – DAY 140
Page 1 of 1
- - - - - - - - - - - - - - -
RULING
I make the following ruling:
1. Mr Matlala must file his statement no later than 29
July 2026.
2. The hearing of his testimony is postponed to 1
September 2026, to continue until the hearing has
been finalised.
- - - - - - - - - - - - -`;
let temporary: string | undefined;
afterEach(() => {
  if (temporary) {
    rmSync(temporary, { recursive: true });
  }
  temporary = undefined;
});

describe('complete short rulings require source review', () => {
  it('routes a complete short ruling to review, never automatic acceptance', () => {
    expect(ruling.length).toBeLessThan(500);
    expect(assessExtractionQuality(ruling, 1, 'ruling').status).toBe('low_density_review');
    expect(assessExtractionQuality(ruling, 1, 'report').status).toBe('quarantined');
    expect(assessExtractionQuality(ruling, 2, 'ruling').status).toBe('quarantined');
    expect(assessExtractionQuality(ruling.slice(0, 299), 1, 'ruling').status).toBe('quarantined');
    expect(assessExtractionQuality('1'.repeat(350), 1, 'ruling').status).toBe('quarantined');
  });

  it('preparation refuses unreviewed text and preserves exact text when approved', async () => {
    temporary = mkdtempSync(path.join(tmpdir(), 'reviewed-ruling-'));
    const bytes = Buffer.from('bound source bytes');
    writeFileSync(path.join(temporary, 'source.pdf'), bytes);
    source.text = ruling;
    source.pageCount = 1;
    const row: RegisterRow = {
      source_id: 'SHORT-RULING', source_title: 'Matlala postponement ruling',
      local_path: 'source.pdf', storage_mode: 'canonical_chunks', ingestion_disposition: 'new_ingest',
      publisher: 'Madlanga Commission', pages: '1', observed_chunks_pmg: '1',
      ingestion_source_root: 'repaired', ingestion_source_path: 'source.pdf',
      ingestion_source_sha256: createHash('sha256').update(bytes).digest('hex'),
      document_class: 'ruling', review_approval: 'pending',
    };
    expect((await prepareDocument(row, { repaired: temporary })).status).toBe('quarantined');
    const reviewed = await prepareDocument({ ...row, review_approval: 'approved' }, { repaired: temporary });
    expect(reviewed.status).toBe('ready');
    if (reviewed.status !== 'ready') throw new Error('Reviewed source was refused');
    expect(reviewed.prepared.chunks).toEqual([ruling.split(/\s+/).join(' ')]);
    expect(reviewed.prepared.extraction.pageCount).toBe(1);
  });
});
