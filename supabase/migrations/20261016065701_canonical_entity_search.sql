-- Canonical discovery search; matches are not verified identity allocations.
CREATE OR REPLACE FUNCTION public.canonical_entity_search_vector(p_name text, p_slug text, p_keywords text[], p_metadata jsonb)
RETURNS tsvector LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = '' AS $$
  SELECT pg_catalog.to_tsvector('simple'::regconfig,
    coalesce(p_name, '') || ' ' || coalesce(p_slug, '') || ' ' ||
    coalesce(array_to_string(p_keywords, ' '), '') || ' ' ||
    coalesce(p_metadata->>'aliases', '') || ' ' || coalesce(p_metadata->>'alias', ''));
$$;
CREATE INDEX IF NOT EXISTS entities_canonical_search_idx ON public.entities USING gin
  (public.canonical_entity_search_vector(name, slug, keywords, metadata)) WHERE active;

CREATE OR REPLACE FUNCTION public.search_canonical_entities(p_query text)
RETURNS TABLE(id uuid, name text, type text, slug text, keywords text[], metadata jsonb)
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' SET statement_timeout = '2s' AS $$
DECLARE terms text[]; expression text; query tsquery;
BEGIN
  IF p_query IS NULL OR char_length(p_query) > 80 THEN RETURN; END IF;
  terms := regexp_split_to_array(trim(regexp_replace(lower(p_query), '[^[:alnum:]]+', ' ', 'g')), '\s+');
  IF cardinality(terms) > 8 OR terms = ARRAY['']::text[] THEN RETURN; END IF;
  SELECT string_agg(quote_literal(term) || ':*', ' & ') INTO expression FROM unnest(terms) term;
  query := to_tsquery('simple'::regconfig, expression);
  RETURN QUERY SELECT e.id, e.name, e.type::text, e.slug, e.keywords, e.metadata
    FROM public.entities e WHERE e.active
    AND public.canonical_entity_search_vector(e.name, e.slug, e.keywords, e.metadata) @@ query
    ORDER BY (lower(e.name) = lower(p_query)) DESC, (lower(e.slug) = lower(p_query)) DESC, e.name, e.id LIMIT 10;
END;
$$;
REVOKE ALL ON FUNCTION public.search_canonical_entities(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.search_canonical_entities(text) TO service_role;
REVOKE ALL ON FUNCTION public.canonical_entity_search_vector(text,text,text[],jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.canonical_entity_search_vector(text,text,text[],jsonb) TO service_role;
