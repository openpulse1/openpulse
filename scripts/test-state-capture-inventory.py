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

    def test_facts_survive(self):
        for fact in ('R' + '9'*13, '22 December 2020\n123 456 789',
                     'pp. 127-130/1234567', 'doi:10.1234/5678901',
                     'R4,040,000 12 345\n678', 'R264 012 345 6789/15',
                     'R89 012 345 6789', '€012 345 6789', 'PO-012-345-6789',
                     'p693-695/012-345-6789', 'Id p0123456789', '12 012 345 678.90',
                     '3,012 345 6789', 'rate @ 10%', 'footnote 12@', 'noise@;',
                     '[ID number removed]', '0'*4 + '\n' + '0'*4 + ' ' + '0'*5):
            self.assertTrue(inv['clean'](fact)[0] == fact, str(len(fact)))
            self.assertFalse(inv['privacy_hits'](fact))

    def test_id_conditions_independently(self):
        def checked(prefix):
            # Compute the check digit independently using the even-position string.
            total = sum(map(int, prefix[::2])) + sum(map(int, str(2*int(prefix[1::2]))))
            return prefix + str(-total % 10)

        for flag in '01':
            value = checked('000229' + '1234' + flag + '8')
            for sep in ('', ' ', '\n'):
                raw = value[:6] + sep + value[6:]
                self.assertEqual(inv['privacy_hits'](raw), 1)
                self.assertEqual(inv['clean'](raw)[0], '[redacted id_number]')
            self.assertFalse(inv['privacy_hits'](value[:-1] + str((int(value[-1])+1)%10)))
        for invalid in ('010229' + '123408', '000229' + '123428'):
            self.assertFalse(inv['privacy_hits'](checked(invalid)))
        for mask in 'X*•':
            self.assertEqual(inv['clean']('010229\n' + mask*7)[0], '[redacted id_number]')

    def test_phones_and_residual_check(self):
        for raw in ('tel: 555 1234', 'Cell 555-1234', 'FAX 5551234', 'mobile: 5551234',
                    'Phone 5551234', '012 345 6789', '081 2345 6789',
                    '+27 82 123 4567', '0027 82 123 4567', '27 82 123 4567'):
            self.assertEqual(inv['privacy_hits'](raw), 1)
            result, counts = inv['clean'](raw)
            self.assertEqual(counts['phone'], 1)
            self.assertFalse(inv['privacy_hits'](result))
        with self.assertRaisesRegex(ValueError, 'CHUNK_PRIVACY'):
            inv['COMMON']['chunk_pages']([dict(physical_page=1, text='tel: 5551234')],
                                         'fixture', 'a'*64, sanitizer=lambda text: (text, {}),
                                         residual=inv['privacy_hits'])

    def test_gazette_baseline(self):
        raw = 'unit@example.invalid R012 345 6789 ' + '9'*13
        self.assertEqual(inv['COMMON']['sanitize'](raw)[0].encode(),
                         b'[redacted email] R012 345 6789 [redacted id_number]')
        self.assertTrue(inv['clean'](raw)[0] == '[redacted email] ' + raw.split(' ', 1)[1])


if __name__ == '__main__':
    unittest.main()
