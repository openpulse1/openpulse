-- Switch match_pmg_content from AND to OR keyword semantics with
-- rarity-weighted ranking. websearch_to_tsquery ANDed every extracted
-- keyword, so generic padding ("parliament", "policy") excluded precise
-- short rows (bill metadata, Q&A replies) outright. Plain OR alone is not
-- enough: ts_rank_cd rewards term density, letting boilerplate-heavy
-- daily-schedule/hansard chunks outrank the actual answer.
--
-- Ranking: fts_rank =
--     sum of idf over keywords matched anywhere in the row  (rarity-weighted
--       coverage: rare terms like "gas"/"mkhwanazi" dominate common ones
--       like "committee"; idf = ln(corpus / (rows containing term + 1)))
--   + max idf over keywords matched in the TITLE  (title relevance boost;
--       max, not sum, so formulaic titles like "Report of the Portfolio
--       Committee on ..." cannot stack generic-term boosts)
--   + ts_rank_cd(fts, query, 32)  (density tiebreak, normalized to [0,1))
--
-- Keywords are split on whitespace and each becomes a quote_literal-escaped
-- prefix term ('gas':*), OR-joined. quote_literal neutralizes tsquery
-- operators (| & ! quotes) — operator characters inside a keyword parse as
-- literal phrase lexemes, never as operators. Pure-punctuation keywords
-- drop out silently; empty/whitespace input yields a NULL tsquery and
-- returns zero rows without error.
--
-- Signature and return shape are unchanged from 20260716000001; only the
-- internal query logic differs. fts_rank remains double precision but on a
-- new scale (idf sums, roughly 0-20) — no caller thresholds it.
-- Measured worst case (5 generic prefix terms, 13k candidate rows): ~760ms.

CREATE OR REPLACE FUNCTION public.match_pmg_content(
  query_keywords text,
  match_count integer DEFAULT 6
)
RETURNS TABLE(
  id uuid,
  pmg_id text,
  content_type text,
  title text,
  body text,
  committee_name text,
  is_premium_committee boolean,
  published_at timestamp with time zone,
  source_url text,
  source_attribution text,
  fts_rank double precision
)
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $function$
  WITH lex AS MATERIALIZED (
    SELECT DISTINCT lexeme
    FROM unnest(regexp_split_to_array(trim(query_keywords), '\s+')) AS lexeme
    WHERE length(trim(lexeme)) > 0
  ),
  terms AS MATERIALIZED (
    SELECT to_tsquery('simple', quote_literal(lexeme) || ':*') AS tq,
           ln((SELECT count(*) FROM pmg_content)::numeric
              / ((SELECT count(*) FROM pmg_content pc2
                  WHERE pc2.fts @@ to_tsquery('simple', quote_literal(lexeme) || ':*')) + 1)) AS idf
    FROM lex
  ),
  parsed AS MATERIALIZED (
    SELECT to_tsquery('simple', string_agg(quote_literal(lexeme) || ':*', ' | ')) AS q
    FROM lex
  )
  SELECT scored.id, scored.pmg_id, scored.content_type, scored.title, scored.body,
         scored.committee_name, scored.is_premium_committee, scored.published_at,
         scored.source_url, scored.source_attribution, scored.fts_rank
  FROM (
    SELECT pc.id, pc.pmg_id, pc.content_type, pc.title, pc.body,
           pc.committee_name, pc.is_premium_committee, pc.published_at,
           pc.source_url, pc.source_attribution,
           (
             (SELECT sum(tm.idf) FROM terms tm WHERE pc.fts @@ tm.tq)
             + (SELECT coalesce(max(tm.idf), 0) FROM terms tm
                WHERE to_tsvector('simple', coalesce(pc.title, '')) @@ tm.tq)
             + ts_rank_cd(pc.fts, parsed.q, 32)
           )::double precision AS fts_rank
    FROM pmg_content pc, parsed
    WHERE pc.fts @@ parsed.q
  ) scored
  ORDER BY scored.fts_rank DESC, scored.published_at DESC NULLS LAST
  LIMIT match_count;
$function$;
