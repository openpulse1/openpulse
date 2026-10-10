-- Separate REST reads bracket each committed promotion. PostgreSQL's xmin
-- changes for every committed row update, regardless of which column changed.
-- Hashing IDs and MVCC versions detects inserts, deletes and updates without
-- repeatedly transferring or detoasting unrelated embeddings and source text.
-- This is a change detector between transactions, not a content checksum.
create or replace function public.document_release_fingerprint(p_source_title text)
returns jsonb language sql stable strict security invoker set search_path = ''
as $$
  select jsonb_build_object(
    'target_rows', (select coalesce(jsonb_agg(to_jsonb(t) order by t.id), '[]'::jsonb)
      from public.knowledge_chunks t where t.source_title = p_source_title),
    'other_rows', count(*),
    'other_documents', count(distinct k.source_title)
      + case when bool_or(k.source_title is null) then 1 else 0 end,
    'other_digest', encode(sha256(convert_to(coalesce(string_agg(
      k.id::text || ':' || k.xmin::text, E'\n' order by k.id), ''), 'UTF8')), 'hex')
  ) from public.knowledge_chunks k where k.source_title is distinct from p_source_title;
$$;
revoke all on function public.document_release_fingerprint(text) from public, anon, authenticated;
grant execute on function public.document_release_fingerprint(text) to service_role;
