create index entity_register_names_words on public.entity_register_names
  using gin (string_to_array(normalized_name, ' '));

-- Directory browsing is not an alias assertion or an identity merge.
create or replace function public.search_entity_directory(p_words text[])
returns table(identity_key text,record_id text,normalized_name text,version_id text)
language sql stable security invoker set search_path=pg_catalog,public as $$
  select n.identity_key,n.record_id,n.normalized_name,n.version_id
  from public.entity_register_names n
  join public.entity_register_heads h on h.version_id=n.version_id
  where not h.revoked and cardinality(p_words) between 1 and 8
    and not exists(select 1 from unnest(p_words) w where w is null or length(w) not between 1 and 80)
    and exists(select 1 from unnest(p_words) w where length(w) >= 2)
    and string_to_array(n.normalized_name,' ') @> p_words
  order by n.normalized_name,n.identity_key limit 10;
$$;
revoke all on function public.search_entity_directory(text[]) from public,anon,authenticated;
grant execute on function public.search_entity_directory(text[]) to service_role;
