-- Bound target JSON materialization on small database instances. Every page
-- carries the same target and non-target MVCC checks for consistent readback.
create function public.document_release_fingerprint_page(
  p_source_title text, p_offset integer default 0, p_limit integer default 40
) returns jsonb language plpgsql stable strict security invoker
set search_path = '' set statement_timeout = '60s'
as $$
begin
  if p_offset < 0 or p_limit < 0 or p_limit > 40 then
    raise exception 'INVALID_FINGERPRINT_PAGE';
  end if;
  return jsonb_build_object(
    'target_rows', (select coalesce(jsonb_agg(to_jsonb(t) order by t.id), '[]'::jsonb)
      from (select * from public.knowledge_chunks where source_title = p_source_title
        order by id limit p_limit offset p_offset) t),
    'target_total', (select count(*) from public.knowledge_chunks where source_title = p_source_title),
    'target_version_digest', (select encode(sha256(convert_to(coalesce(string_agg(
      k.id::text || ':' || k.xmin::text, E'\n' order by k.id), ''), 'UTF8')), 'hex')
      from public.knowledge_chunks k where k.source_title = p_source_title),
    'other_rows', count(*),
    'other_documents', count(distinct k.source_title)
      + case when bool_or(k.source_title is null) then 1 else 0 end,
    'other_digest', encode(sha256(convert_to(coalesce(string_agg(
      k.id::text || ':' || k.xmin::text, E'\n' order by k.id), ''), 'UTF8')), 'hex')
  ) from public.knowledge_chunks k where k.source_title is distinct from p_source_title;
end;
$$;
revoke all on function public.document_release_fingerprint_page(text, integer, integer) from public, anon, authenticated;
grant execute on function public.document_release_fingerprint_page(text, integer, integer) to service_role;
notify pgrst, 'reload schema';
