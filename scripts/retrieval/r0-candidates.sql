-- R0 candidates, read-only: the live hybrid search's top :'mc' chunks per question, with their
-- text and the frozen relevance flag, for rerankers to reorder. :'p' is the r0-payload JSON.
begin read only;
select jsonb_build_object('qid', q.x->>'id', 'rank', m.ord, 'id', m.id, 'title', k.source_title, 'content', k.content,
  'rel', (k.source_title ilike (q.x->>'document')||'%'
   and ((q.x ? 'answer' and position(lower(q.x->>'answer') in lower(regexp_replace(k.content,'\s+',' ','g'))) > 0)
     or (q.x ? 'answer_regex' and regexp_replace(k.content,'\s+',' ','g') ~* (q.x->>'answer_regex')))))
from jsonb_array_elements(:'p'::jsonb) q(x),
  lateral (select r.id, r.ord from match_knowledge_chunks((q.x->>'emb')::vector, q.x->>'kw', (:'mc')::int)
           with ordinality r(id, source_title, document_type, content, chunk_index, institution, province_tags,
             topic_tags, embedding_model_version, rrf_score, vector_rank, fts_rank, matched_by, ord)) m
join knowledge_chunks k on k.id = m.id
order by q.x->>'id', m.ord;
rollback;
