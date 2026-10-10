-- Read-only release verification without transferring every embedding repeatedly.
create function public.document_release_fingerprint(p_source_title text)
returns jsonb language sql stable strict security invoker set search_path = ''
as $$
  select jsonb_build_object(
    'target_rows', coalesce(jsonb_agg(to_jsonb(k) order by k.id)
      filter (where k.source_title = p_source_title), '[]'::jsonb),
    'other_rows', count(*) filter (where k.source_title is distinct from p_source_title),
    'other_documents', count(distinct k.source_title)
      filter (where k.source_title is distinct from p_source_title)
      + case when bool_or(k.source_title is null) then 1 else 0 end,
    'other_digest', encode(sha256(convert_to(coalesce(string_agg(
      k.id::text || ':' || encode(sha256(convert_to(to_jsonb(k)::text, 'UTF8')), 'hex'),
      E'\n' order by k.id) filter (where k.source_title is distinct from p_source_title), ''), 'UTF8')), 'hex')
  ) from public.knowledge_chunks k;
$$;
revoke all on function public.document_release_fingerprint(text) from public, anon, authenticated;
grant execute on function public.document_release_fingerprint(text) to service_role;
