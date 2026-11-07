-- Phase 3.7 milestone 1: entity_held_source_text looks source rows up by primary key.
-- The 20261106090000 definition compared id::text = p_record, which cannot use the
-- primary key index, so every matter anchor and participant write scanned the whole
-- source table. articles, pmg_content and knowledge_chunks all have uuid primary keys.
-- Results are unchanged: id::text is always the lowercase hyphenated uuid form, so only a
-- record id already in exactly that form can match; anything else (another uuid spelling,
-- a window suffix, malformed text, null) still finds no row and returns null instead of
-- raising. An unsupported source table still raises MATTER_PARTICIPANT_SOURCE_UNSUPPORTED.
begin;

-- The source text exactly as corpusSourceFor (lib/entities/corpus-discovery.ts) builds it:
-- non-empty parts joined by a blank line; articles count only when platform = 'rss';
-- knowledge chunks contribute their content only. Null when the row is absent or empty.
create or replace function public.entity_held_source_text(p_identity text, p_record text)
returns text language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare v text; v_id uuid;
begin
  if p_identity is null or p_identity not in ('articles', 'pmg_content', 'knowledge_chunks') then
    raise exception 'MATTER_PARTICIPANT_SOURCE_UNSUPPORTED';
  end if;
  if p_record is null or p_record !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return null;
  end if;
  v_id := p_record::uuid;
  if p_identity = 'articles' then
    select nullif(concat_ws(E'\n\n', nullif(a.title, ''), nullif(a.content, '')), '') into v
      from public.articles a where a.id = v_id and a.platform = 'rss';
  elsif p_identity = 'pmg_content' then
    select nullif(concat_ws(E'\n\n', nullif(m.title, ''), nullif(m.body, '')), '') into v
      from public.pmg_content m where m.id = v_id;
  else
    select nullif(k.content, '') into v from public.knowledge_chunks k where k.id = v_id;
  end if;
  return v;
end $$;

-- create or replace keeps the existing grants; restated so the boundary is explicit.
revoke all on function public.entity_held_source_text(text, text) from public, anon, authenticated;
grant execute on function public.entity_held_source_text(text, text) to service_role;

commit;
