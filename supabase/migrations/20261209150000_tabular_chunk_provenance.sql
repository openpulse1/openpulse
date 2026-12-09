-- Official spreadsheets and CSV files (election results, elected councillor lists) are cited by
-- sheet and physical 1-based row. For those chunks page_start/page_end and every span's
-- original_page count rows of the named sheet (source_table); PDF chunks are unchanged.
-- Replacing the function keeps both existing check constraints; existing rows all carry the PDF basis.
begin;

create or replace function public.valid_chunk_provenance(p jsonb, first_page integer, last_page integer)
returns boolean language plpgsql immutable security invoker set search_path = ''
as $$
declare
  s jsonb;
  previous_original integer := 0;
  previous_derivative integer := 0;
  words integer := 0;
  field text;
begin
  if p is null then return first_page is null and last_page is null; end if;
  if jsonb_typeof(p) <> 'object' or first_page is null or last_page is null then return false; end if;
  foreach field in array array['version','original_pages','derivative_pages','page_start','page_end',
    'derivative_page_start','derivative_page_end','word_start','word_end_exclusive'] loop
    if jsonb_typeof(p->field) is distinct from 'number' or not (p->>field) ~ '^[0-9]+$' then return false; end if;
  end loop;
  foreach field in array array['source_id','original_file','derivative_file','source_url','source_author'] loop
    if jsonb_typeof(p->field) is distinct from 'string' or length(btrim(p->>field)) = 0 then return false; end if;
  end loop;
  if not (p ?& array['version','source_id','manifest_sha256','original_sha256','original_file',
    'original_pages','derivative_sha256','derivative_file','derivative_pages','source_content_hash',
    'chunk_sha256','page_reference_basis','page_start','page_end','derivative_page_start',
    'source_url','source_author','publication_date','publication_date_state',
    'derivative_page_end','word_start','word_end_exclusive','source_spans','omissions','corrections_sha256','corrections'])
    or p->>'version' is distinct from '1'
    or p->>'page_reference_basis' is null
    or p->>'page_reference_basis' not in ('original_pdf_physical_page_1_based','source_table_row_1_based')
    -- A table row reference names its sheet; a PDF page reference does not.
    or (p->>'page_reference_basis' = 'source_table_row_1_based') is distinct from (p ? 'source_table')
    or (p ? 'source_table' and (jsonb_typeof(p->'source_table') is distinct from 'string'
      or length(btrim(p->>'source_table')) = 0 or length(p->>'source_table') > 200))
    or first_page < 1 or last_page < first_page
    or first_page is distinct from (p->>'page_start')::integer
    or last_page is distinct from (p->>'page_end')::integer
    or last_page > (p->>'original_pages')::integer
    or jsonb_typeof(p->'source_spans') is distinct from 'array'
    or jsonb_typeof(p->'omissions') is distinct from 'array'
    or length(p->>'source_id') = 0
    then return false; end if;
  if p->>'publication_date_state' = 'unknown' then
    if p->'publication_date' is distinct from 'null'::jsonb then return false; end if;
  elsif p->>'publication_date_state' = 'known' then
    if jsonb_typeof(p->'publication_date') is distinct from 'string'
      or not (p->>'publication_date') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then return false; end if;
    perform (p->>'publication_date')::date;
  else return false;
  end if;
  foreach s in array array[p->'manifest_sha256',p->'original_sha256',p->'derivative_sha256',
    p->'source_content_hash',p->'chunk_sha256',p->'corrections_sha256'] loop
    if jsonb_typeof(s) is distinct from 'string' or not (s #>> '{}') ~ '^[0-9a-f]{64}$' then return false; end if;
  end loop;
  if jsonb_array_length(p->'source_spans') = 0 then return false; end if;
  for s in select value from jsonb_array_elements(p->'source_spans') loop
    foreach field in array array['original_page','derivative_page','word_start','word_end_exclusive'] loop
      if jsonb_typeof(s->field) is distinct from 'number' or not (s->>field) ~ '^[0-9]+$' then return false; end if;
    end loop;
    if not (s ?& array['original_page','derivative_page','word_start','word_end_exclusive'])
      or (s->>'original_page')::integer <= previous_original
      or (s->>'derivative_page')::integer <= previous_derivative
      or (s->>'original_page')::integer > (p->>'original_pages')::integer
      or (s->>'derivative_page')::integer > (p->>'derivative_pages')::integer
      or (s->>'word_start')::integer < 0
      or (s->>'word_end_exclusive')::integer <= (s->>'word_start')::integer
      then return false; end if;
    previous_original := (s->>'original_page')::integer;
    previous_derivative := (s->>'derivative_page')::integer;
    words := words + (s->>'word_end_exclusive')::integer - (s->>'word_start')::integer;
  end loop;
  return coalesce(
    (p->'source_spans'->0->>'original_page')::integer = first_page
    and previous_original = last_page
    and (p->'source_spans'->0->>'derivative_page')::integer = (p->>'derivative_page_start')::integer
    and previous_derivative = (p->>'derivative_page_end')::integer
    and (p->>'word_start')::integer >= 0
    and words > 0 and words = (p->>'word_end_exclusive')::integer - (p->>'word_start')::integer,
    false);
exception when others then return false;
end;
$$;
revoke all on function public.valid_chunk_provenance(jsonb,integer,integer) from public, anon, authenticated;
grant execute on function public.valid_chunk_provenance(jsonb,integer,integer) to service_role;

commit;
