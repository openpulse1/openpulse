-- R0 retrieval run, read-only. :'p' is a JSON array of {id, document, answer|answer_regex, emb, kw}.
-- Modes: hybrid = the live match_knowledge_chunks(emb, kw, 10) exactly as PULSE calls it for a
-- general question; vector = the same embedding's top 10 by cosine alone. A returned chunk is
-- relevant by the frozen rule in docs/retrieval/r0/questions-v1.json.
begin read only;
with q as (select x from jsonb_array_elements(:'p'::jsonb) x),
runs as (
  select q.x, 'hybrid' mode, m.ord rank, m.id from q,
    lateral (select r.id, r.ord from match_knowledge_chunks((q.x->>'emb')::vector, q.x->>'kw', 10)
             with ordinality r(id, source_title, document_type, content, chunk_index, institution, province_tags,
               topic_tags, embedding_model_version, rrf_score, vector_rank, fts_rank, matched_by, ord)) m
  union all
  select q.x, 'vector', v.ord, v.id from q,
    lateral (select id, row_number() over (order by k.embedding <=> (q.x->>'emb')::vector) ord
             from (select id, embedding from knowledge_chunks where embedding is not null and classification_status <> 'rejected'
                   order by embedding <=> (q.x->>'emb')::vector limit 10) k) v
)
select r.x->>'id', r.mode, r.rank, left(k.source_title, 60),
  (k.source_title ilike (r.x->>'document')||'%'
   and ((r.x ? 'answer' and position(lower(r.x->>'answer') in lower(regexp_replace(k.content,'\s+',' ','g'))) > 0)
     or (r.x ? 'answer_regex' and regexp_replace(k.content,'\s+',' ','g') ~* (r.x->>'answer_regex'))))::int,
  (k.source_title ilike (r.x->>'document')||'%')::int
from runs r join knowledge_chunks k on k.id = r.id order by 1, 2, 3;
rollback;
