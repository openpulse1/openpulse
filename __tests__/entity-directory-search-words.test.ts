import { describe, expect, it } from 'vitest';
import { directorySearchWords, queryNameForms } from '@/lib/entities/repository';

describe('directorySearchWords', () => {
  describe('standard names', () => {
    it('splits "John Steenhuisen" into ["john", "steenhuisen"]', () => {
      expect(directorySearchWords('John Steenhuisen')).toEqual(['john', 'steenhuisen']);
    });

    it('splits "S’bongiseni Vilakazi" into ["s", "bongiseni", "vilakazi"]', () => {
      expect(directorySearchWords('S’bongiseni Vilakazi')).toEqual(['s', 'bongiseni', 'vilakazi']);
    });

    it('splits "Kingsley\'s Wakelin" into ["kingsley", "s", "wakelin"]', () => {
      expect(directorySearchWords("Kingsley's Wakelin")).toEqual(['kingsley', 's', 'wakelin']);
    });
  });

  describe('apostrophe normalisation', () => {
    it('produces identical words for straight and curly apostrophes', () => {
      const straight = directorySearchWords("O'Sullivan");
      const curly = directorySearchWords('O\u2019Sullivan');
      expect(straight).toEqual(curly);
      expect(straight).toEqual(['o', 'sullivan']);
    });
  });

  describe('Unicode accents', () => {
    it('preserves accented characters', () => {
      const words = directorySearchWords('José Fūkîlé');
      expect(words).toEqual(['josé', 'fūkîlé']);
    });
  });

  describe('deduplication', () => {
    it('deduplicates repeated words', () => {
      expect(directorySearchWords('John John Smith')).toEqual(['john', 'smith']);
    });

    it('deduplicates case variants of the same word', () => {
      expect(directorySearchWords('John JOHN john')).toEqual(['john']);
    });
  });

  describe('empty and trivial input', () => {
    it('returns empty array for an empty string', () => {
      expect(directorySearchWords('')).toEqual([]);
    });

    it('returns empty array for punctuation-only input', () => {
      expect(directorySearchWords('!@#$%')).toEqual([]);
    });

    it('returns empty array for a lone initial', () => {
      expect(directorySearchWords('A')).toEqual([]);
    });

    it('returns empty array for a string of lone initials', () => {
      expect(directorySearchWords('J F K')).toEqual([]);
    });
  });

  describe('limits', () => {
    it('refuses more than eight distinct words', () => {
      expect(directorySearchWords('one two three four five six seven eight nine')).toEqual([]);
    });

    it('refuses a word longer than 80 characters', () => {
      const long = 'a'.repeat(81);
      expect(directorySearchWords(`John ${long}`)).toEqual([]);
    });

    it('accepts exactly eight distinct words', () => {
      const words = directorySearchWords('one two three four five six seven eight');
      expect(words).toHaveLength(8);
    });

    it('accepts a word of exactly 80 characters', () => {
      const long = 'a'.repeat(80);
      const words = directorySearchWords(`John ${long}`);
      expect(words).toEqual(['john', long]);
    });
  });
});

describe('queryNameForms', () => {
  describe('surname alone', () => {
    it('produces no exact identity phrase for a surname alone', () => {
      expect(queryNameForms('Steenhuisen')).toEqual([]);
    });

    it('produces no exact identity phrase for a single word', () => {
      expect(queryNameForms('Zuma')).toEqual([]);
    });
  });

  describe('shortened names', () => {
    it('does not manufacture middle names not present in the query', () => {
      // "John Steenhuisen" only has two words; the only contiguous 2+-word form
      // is the full name itself — no middle name is invented.
      const forms = queryNameForms('John Steenhuisen');
      expect(forms).toEqual(['john steenhuisen']);
    });

    it('treats an initial as a word, not a placeholder for expansion', () => {
      // "J. Steenhuisen" normalises to "j steenhuisen"; the "j" stays as "j"
      const forms = queryNameForms('J. Steenhuisen');
      expect(forms).toEqual(['j steenhuisen']);
    });
  });
});
