-- Bounded source updates avoid rewriting unchanged full-text index entries.
create function public.upsert_pmg_chunks(p_rows jsonb)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare changed integer;
begin
  if jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'PMG_ROWS_MUST_BE_ARRAY' using errcode = '22023';
  end if;
  if jsonb_array_length(p_rows) > 100 then
    raise exception 'PMG_BATCH_TOO_LARGE' using errcode = '22023';
  end if;
  insert into public.pmg_content as current
    (pmg_id, content_type, title, body, committee_name, is_premium_committee,
     published_at, source_url, source_attribution, chunk_index, total_chunks)
  select pmg_id, content_type, title, body, committee_name, is_premium_committee,
    published_at, source_url, source_attribution, chunk_index, total_chunks
  from jsonb_to_recordset(p_rows) as incoming
    (pmg_id text, content_type text, title text, body text, committee_name text,
     is_premium_committee boolean, published_at timestamptz, source_url text,
     source_attribution text, chunk_index integer, total_chunks integer)
  on conflict (pmg_id, content_type, chunk_index) do update set
    title = excluded.title, body = excluded.body,
    committee_name = excluded.committee_name,
    is_premium_committee = excluded.is_premium_committee,
    published_at = excluded.published_at, source_url = excluded.source_url,
    source_attribution = excluded.source_attribution, total_chunks = excluded.total_chunks
  where (current.title, current.body, current.committee_name,
    current.is_premium_committee, current.published_at, current.source_url,
    current.source_attribution, current.total_chunks) is distinct from
    (excluded.title, excluded.body, excluded.committee_name,
    excluded.is_premium_committee, excluded.published_at, excluded.source_url,
    excluded.source_attribution, excluded.total_chunks);
  get diagnostics changed = row_count;
  return changed;
end;
$$;
revoke all on function public.upsert_pmg_chunks(jsonb) from public, anon, authenticated;
grant execute on function public.upsert_pmg_chunks(jsonb) to service_role;
