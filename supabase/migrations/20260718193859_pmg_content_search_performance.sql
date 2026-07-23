-- Performance + recency rewrite of match_pmg_content.
--
-- The previous version (20260718000001) scored every row matching the OR
-- query (13k+ rows for generic keyword sets) with per-term subplans, and its
-- prefix (:*) tsqueries forced GIN recheck — detoasting the fts tsvector for
-- every candidate row. Cold-cache calls reached ~6s through PostgREST and
-- intermittently exceeded the authenticator role's statement_timeout=8s,
-- surfacing as "PMG RPC error: canceling statement due to statement timeout"
-- and an empty PARLIAMENTARY RECORD section in the agent prompt.
--
-- Design changes:
-- 1. Exact-lexeme matching (no :* prefix). GIN lookups become recheck-free,
--    so document-frequency probes never detoast row data. Semantics change
--    from 20260718000001: "question" no longer matches "questions".
-- 2. Document frequency (df) comes from pg_stats.most_common_elems for
--    lexemes in the statistics (instant — covers every common term); rare or
--    unlisted terms fall back to a real count capped at 1000 rows, bounding
--    the worst-case probe. Corpus size uses pg_class.reltuples. IDF needs
--    only rough df, so estimate drift after ingests is harmless.
-- 3. Candidate generation is per-term, not whole-OR: only the rarest terms
--    (rarity rank 1, plus terms with df <= 2500, max 4 terms) are scanned,
--    each contributing its top 100 rows by single-term ts_rank_cd. Rare,
--    discriminative terms keep their matches (the Gas Bill / "Police" reply
--    rows a raw density pre-rank would cut); ubiquitous terms still score
--    but never drive an expensive scan.
-- 4. Scoring runs on the bounded candidate set (<= ~400 rows):
--    fts_rank = sum of idf over matched keywords          (rarity-weighted coverage)
--             + max idf over keywords matched in TITLE    (title boost; max not sum,
--               so formulaic titles cannot stack generic-term credit)
--             + ts_rank_cd(fts, OR-query, 32)             (density tiebreak, [0,1))
--             + 1 / (1 + years_since_published)           (recency: +1.0 for today,
--               ~+0.08 for 2014; null published_at gets 0; future dates clamp to +1.0.
--               Small additive boost — breaks near-ties toward recent records
--               without overriding a clearly stronger lexical match.)
--
-- Keywords are split on whitespace, quote_literal-escaped (tsquery operators
-- | & ! and quotes parse as literal lexemes, never as operators), empty or
-- punctuation-only input returns zero rows without error.
--
-- Signature and return shape unchanged. fts_rank scale is idf-sum based
-- (roughly 0-20); no caller thresholds it (searchPmgContent passes it through
-- and preserves row order).
--
-- Benchmarked as authenticator -> SET ROLE service_role (PostgREST's exact
-- role chain) with statement_timeout='8s' enforced, on the live 36k-row
-- corpus. run1 = first call of the session, run2 = warm:
--   'Gas Bill parliament energy policy'   888ms / 24ms   (was: timeout >8s cold)
--   'parliament energy policy'             14ms / 14ms
--   'Police portfolio committee'          826ms / 21ms
--   'Mkhwanazi inquiry committee'         243ms / 20ms
--   'committee question parliament'      2044ms / 37ms   (degenerate all-generic)
--   "O'Reilly a|b !c"                    1533ms / 154ms  (adversarial)
--   '' / '&& -- !!'                        ~2ms, zero rows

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
  corpus AS MATERIALIZED (
    SELECT greatest(reltuples, 1)::numeric AS n
    FROM pg_class WHERE oid = 'public.pmg_content'::regclass
  ),
  fts_stats AS MATERIALIZED (
    SELECT most_common_elems::text::text[] AS elems,
           most_common_elem_freqs AS freqs
    FROM pg_stats
    WHERE schemaname = 'public' AND tablename = 'pmg_content' AND attname = 'fts'
  ),
  term_stats AS MATERIALIZED (
    SELECT t.tq,
           COALESCE(
             (SELECT (s.freqs[array_position(s.elems, t.norm)] * (SELECT n FROM corpus))::bigint
              FROM fts_stats s
              WHERE array_position(s.elems, t.norm) IS NOT NULL),
             (SELECT count(*) FROM (
                SELECT 1 FROM pmg_content pc WHERE pc.fts @@ t.tq LIMIT 1000
              ) capped)
           ) AS df
    FROM (SELECT lexeme, lower(lexeme) AS norm,
                 to_tsquery('simple', quote_literal(lexeme)) AS tq
          FROM lex) t
  ),
  terms AS MATERIALIZED (
    SELECT tq, df, ln((SELECT n FROM corpus) / (df + 1)) AS idf,
           row_number() OVER (ORDER BY df ASC) AS rarity_rank
    FROM term_stats
    WHERE df > 0
  ),
  cand_terms AS MATERIALIZED (
    SELECT tq FROM terms
    WHERE rarity_rank <= 4 AND (rarity_rank = 1 OR df <= 2500)
  ),
  term_hits AS MATERIALIZED (
    SELECT DISTINCT h.id
    FROM cand_terms ct
    CROSS JOIN LATERAL (
      SELECT pc.id
      FROM pmg_content pc
      WHERE pc.fts @@ ct.tq
      ORDER BY ts_rank_cd(pc.fts, ct.tq, 32) DESC, pc.published_at DESC NULLS LAST
      LIMIT 100
    ) h
  ),
  parsed AS MATERIALIZED (
    SELECT to_tsquery('simple', string_agg(quote_literal(lexeme), ' | ')) AS q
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
             + (CASE WHEN pc.published_at IS NULL THEN 0
                ELSE 1.0 / (1.0 + greatest(0, extract(epoch FROM (now() - pc.published_at)) / 31557600.0)) END)
           )::double precision AS fts_rank
    FROM pmg_content pc
    JOIN term_hits th ON th.id = pc.id
    CROSS JOIN parsed
  ) scored
  ORDER BY scored.fts_rank DESC, scored.published_at DESC NULLS LAST
  LIMIT match_count;
$function$;
