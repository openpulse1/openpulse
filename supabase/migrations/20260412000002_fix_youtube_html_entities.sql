-- Fix HTML entities in existing YouTube article titles
UPDATE articles
SET title = REPLACE(
  REPLACE(
    REPLACE(
      REPLACE(
        REPLACE(
          REPLACE(title, '&amp;', '&'),
          '&lt;', '<'),
        '&gt;', '>'),
      '&quot;', '"'),
    '&#39;', ''''),
  '&apos;', '''')
WHERE platform = 'youtube'
  AND (
    title LIKE '%&amp;%'
    OR title LIKE '%&lt;%'
    OR title LIKE '%&gt;%'
    OR title LIKE '%&quot;%'
    OR title LIKE '%&#39;%'
    OR title LIKE '%&apos;%'
  );
