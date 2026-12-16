-- Read-only inventory. The two legs in 20260701181243 both exclude
-- rejected rows. Refuse to infer zero if the installed body has drifted.
begin isolation level repeatable read read only;
set local statement_timeout = '30s';
select classification_status, count(*) as chunks,
       count(embedding) as with_embedding,
       count(*) filter (where length(fts) > 0) as with_lexemes
from public.knowledge_chunks group by classification_status order by classification_status;

with rpc as (
  select prosrc from pg_proc
  where oid = 'public.match_knowledge_chunks(vector,text,integer,integer)'::regprocedure
)
select count(*) as rejected_total,
       count(*) filter (where embedding is not null or length(fts) > 0) as candidates_without_filters,
       case when (select md5(prosrc) from rpc) = 'f6a21aa0bdb52a3a74cf1e330238c6a7'
            then 0 else null end as rejected_returnable,
       (select md5(prosrc) from rpc) as installed_body_md5
from public.knowledge_chunks where classification_status = 'rejected';
rollback;
