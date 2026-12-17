"""Offline regression tests for reviewed physical-page inventories."""
import runpy
import unittest
from pathlib import Path

inv = runpy.run_path(str(Path(__file__).with_name('prepare-state-capture-inventory.py')))


class ReviewedInventory(unittest.TestCase):
    def test_order_blank_and_page_boundaries(self):
        pages = inv['reviewed_pages']('=== page 1 ===\nIntro\n=== page 2 ===\n\n=== page 3 ===\n' + 'text ' * 401, 3)
        records, omitted, _, _, _ = inv['COMMON']['chunk_pages'](pages, 'fixture', 'a'*64, sanitizer=inv['clean'])
        self.assertEqual([r['page_start'] for r in records], [1, 3, 3])
        self.assertTrue(all(r['page_start'] == r['page_end'] for r in records))
        self.assertEqual([r['word_count'] for r in records], [1, 400, 1])
        self.assertEqual([r['physical_page'] for r in omitted], [2])

    def test_missing_duplicate_and_reordered_pages_fail(self):
        for text in ('=== page 1 ===', '=== page 1 ===\n=== page 1 ===',
                     '=== page 2 ===\n=== page 1 ===', 'unexpected\n=== page 1 ===\n=== page 2 ==='):
            with self.assertRaises(ValueError):
                inv['reviewed_pages'](text, 2)

    def test_wrapped_numeric_columns(self):
        clean, counts = inv['clean']('0' * 4 + '\n' + '0' * 4 + ' ' + '0' * 5)
        self.assertEqual(counts['id_number'], 1)
        self.assertEqual(clean, '[redacted id_number]')

    def test_private_patterns_and_ocr_noise(self):
        raw = 'unit@example.invalid @ ' + '0'*13 + ' and ' + ' '.join('0'*13) + ' or ' + '0'*10
        clean, counts = inv['clean'](raw)
        self.assertEqual(counts['email'], 1)
        self.assertEqual(counts['phone'], 1)
        self.assertEqual(counts['contact_marker'], 1)
        self.assertEqual(counts['id_number'], 2)
        self.assertFalse(inv['COMMON']['privacy_hits'](clean))
        self.assertNotIn('0', clean)


if __name__ == '__main__':
    unittest.main()
