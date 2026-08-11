-- Use one collision-resistant URL hash format across every ingestion path.

do $$
declare
  duplicate_urls integer;
begin
  if to_regclass('public.articles') is null then
    raise exception 'Precondition failed: public.articles is missing'
      using errcode = '55000';
  end if;

  if to_regprocedure('extensions.digest(bytea,text)') is null then
    raise exception 'Precondition failed: extensions.digest(bytea,text) is unavailable'
      using errcode = '55000';
  end if;

  if exists (
    select 1 from pg_constraint
    where conrelid = 'public.articles'::regclass
      and conname = 'articles_url_hash_sha256_check'
  ) then
    raise exception 'Precondition failed: articles_url_hash_sha256_check already exists'
      using errcode = '55000';
  end if;

  select count(*) into duplicate_urls
  from (
    select url
    from public.articles
    group by url
    having count(*) > 1
  ) duplicates;

  if duplicate_urls <> 0 then
    raise exception 'Precondition failed: found % duplicate article URLs', duplicate_urls
      using errcode = '55000';
  end if;
end;
$$;

update public.articles
set url_hash = encode(extensions.digest(convert_to(url, 'UTF8'), 'sha256'), 'hex')
where url_hash is distinct from encode(extensions.digest(convert_to(url, 'UTF8'), 'sha256'), 'hex');

alter table public.articles
  add constraint articles_url_hash_sha256_check
  check (url_hash ~ '^[0-9a-f]{64}$')
  not valid;

alter table public.articles
  validate constraint articles_url_hash_sha256_check;
