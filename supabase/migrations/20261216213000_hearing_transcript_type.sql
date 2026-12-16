-- Reviewed intake and final publication must accept the same document classes.
begin;
set local lock_timeout = '5s';
do $$
declare
  tab text;
  old_name text;
  old_expr text;
  allowed constant text[] := array['article','white_paper','report','speech','press_release',
    'manifesto','ruling','parliamentary_record','budget','policy_document','research_document',
    'legislation','municipal_notice'];
begin
  foreach tab in array array['knowledge_chunk_staging','knowledge_chunks'] loop
    old_name := tab || '_document_type_check';
    select pg_get_expr(conbin,conrelid) into strict old_expr from pg_constraint
      where conrelid=format('public.%I',tab)::regclass and conname=old_name and contype='c' and convalidated;
    if (select array_agg(m[1] order by m[1]) from regexp_matches(old_expr, '''([a-z_]+)''','g') m)
       is distinct from (select array_agg(v order by v) from unnest(allowed) v)
      then raise exception 'TRANSCRIPT_TYPE_CONSTRAINT_DRIFT'; end if;
    execute format('alter table public.%I drop constraint %I, add constraint %I check (document_type = any (%L::text[]))',
      tab,old_name,old_name,array_append(allowed,'hearing_transcript'));
  end loop;
end $$;
commit;
