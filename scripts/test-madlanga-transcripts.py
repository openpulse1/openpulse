import json
from pathlib import Path
import subprocess
import tempfile
import unittest
import madlanga_transcripts as m


def synthetic():
    stream = b'BT /F1 12 Tf 40 740 Td (18 SEPTEMBER 2025 - DAY 2) Tj 0 -25 Td (MR EXAMPLE: Public evidence.) Tj ET'
    objects = [b'<< /Type /Catalog /Pages 2 0 R >>', b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
               b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
               b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
               b'<< /Length %d >>\nstream\n%s\nendstream' % (len(stream), stream)]
    pdf = b'%PDF-1.4\n'
    offsets = b'0000000000 65535 f \n'
    for i, obj in enumerate(objects, 1):
        offsets += b'%010d 00000 n \n' % len(pdf)
        pdf += b'%d 0 obj\n%s\nendobj\n' % (i, obj)
    return pdf + b'xref\n0 6\n' + offsets + b'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n' % len(pdf)


DATA = synthetic()
SPEC = dict(day=2, date='2025-09-18', witness='MR EXAMPLE', sha256=m.digest(DATA),
            public_reviewed=True, clearance_sha256=m.digest(b'synthetic'))


class Tests(unittest.TestCase):
    def test_layout(self):
        for day, label in [(2, 'ADV SELLO SC'), (4, 'LT GEN MASEMOLA'), (45, 'MINISTER MCHUNU')]:
            fixture = json.loads(Path(f'__tests__/fixtures/madlanga-transcripts/day-{day}.json').read_text())
            rows = list(m.turns([fixture['layout']], SPEC))
            self.assertEqual([r[1] for r in rows], list(range(1, 6)))
            self.assertIn(label, [r[2] for r in rows])
            with self.assertRaisesRegex(ValueError, 'INDEXING_HOLD'):
                m.check_headers(fixture['headers'])
            with self.assertRaisesRegex(ValueError, 'INDEXING_HOLD'):
                m.checked_spec(dict(SPEC, sha256=fixture['sha256']))

    def test_boundaries(self):
        pages = ['18 SEPTEMBER 2025 - DAY 2\nCHAIRPERSON: Question?\nMR EXAMPLE: ' + 'answer ' * 700,
                 'continued\nADV TEST: Another question?']
        rows = m.records(SPEC, pages)
        self.assertEqual([(r['page_start'], r['hearing']['turn']) for r in rows],
                         [(1, 1), (1, 2), (1, 2), (2, 2), (2, 3)])
        self.assertEqual(sum(r['text'].count('answer') for r in rows), 700)
        self.assertTrue(all(r['word_count'] <= 400 for r in rows))

    def test_privacy(self):
        for text in ['*' * 13, '-'.join('X' * 13), 'in-camera', 'redacted', 'WITNESS A']:
            with self.assertRaises(ValueError):
                m.check_text(text)

    def test_release(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            root = home / 'candidate'
            self.assertEqual(m.package(SPEC, DATA)['chunks'], 1)
            self.assertFalse(root.exists())
            summary = m.package(SPEC, DATA, root)
            self.assertEqual(summary, m.package(SPEC, DATA, root))
            snapshot = home / 'snapshot.json'
            snapshot.write_text(json.dumps(dict(schema_version='entity_identity_snapshot_v1',
                entities=[dict(id='aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa', name='Example Institution', type='institution')])))
            release = root / 'release/release.json'
            enrichment = home / 'enrichment'
            subprocess.run(['python3', '-B', 'scripts/prepare-knowledge-enrichment.py', '--release', release,
                '--release-sha256', summary['release_sha256'], '--entity-snapshot', snapshot,
                '--entity-snapshot-sha256', m.digest(snapshot.read_bytes()), '--output', enrichment], check=True)
            manifest = enrichment / 'manifest.json'
            output = subprocess.check_output(['node_modules/.bin/tsx', 'scripts/ingest-document-chunks.ts',
                f'--release={release}', '--sha256=' + summary['release_sha256'], '--dry-run',
                f'--enrichment={enrichment}', '--enrichment-sha256=' + m.digest(manifest.read_bytes())])
            self.assertIn(b'offline_chunk_integrity_pass', output)
            (root / 'chunks.jsonl').write_text('changed')
            with self.assertRaisesRegex(ValueError, 'PACKAGE_DRIFT'):
                m.package(SPEC, DATA, root)


if __name__ == '__main__':
    unittest.main()
