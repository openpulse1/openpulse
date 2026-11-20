begin;

create or replace function public.person_mention_attachment_lexicon()
returns jsonb language sql immutable security invoker set search_path=pg_catalog,public as $$
  select jsonb_build_object(
    'abbreviations',to_jsonb(array['mr','mrs','ms','dr','prof','adv','hon','rev','st','mt','no','jr','sr','gen','col','capt','sgt','lt','cllr','inc','ltd','co','vs']::text[]),
    'clause',to_jsonb(array['namesake','namesakes','same name','not the same','not be the same','not to be the same','also named','also called','by the name of','not to be confused','no relation','impostor','imposter','impersonator','impersonating','impersonation','parody','fake','no affiliation','no connection','no link','no ties','not affiliated','unaffiliated','not associated','is not the','was not the','isn t the','wasn t the','not a member','not related','unrelated']::text[]),
    'near',to_jsonb(array['not','never','neither','nor','different','another','unlike','distinct','mistaken','mistakenly','confused','confuse','confusion','isn t','wasn t','aren t','weren t','doesn t','don t','didn t','hasn t','haven t','hadn t','can t','couldn t','won t','wouldn t','shouldn t','ain t','other than','rather than','as opposed to','instead of']::text[]),
    'preName',to_jsonb(array['named','called','dubbed','surnamed','other','second']::text[]),
    'document',to_jsonb(array['namesake','namesakes','no relation','same name','not to be confused','also named','also called']::text[]),
    'title',to_jsonb(array['leader','boss','chief','head','chair','chairperson','chairman','chairwoman','deputy','president','vice','member','members','spokesperson','spokesman','spokeswoman','secretary','general','treasurer','organiser','organizer','founder','cofounder','co','director','manager','convenor','convener','coordinator','commissioner','minister','mec','mayor','councillor','mp','mpl','official','officials','officer','investigator','advocate','counsel','judge','ceo','executive','representative','delegate','acting','interim','senior','national','provincial','regional','former','s','mr','mrs','ms','dr','prof','adv','hon','rev']::text[]),
    'connectors',to_jsonb(array['of','at','for','from','in','on','with']::text[]),
    'copulas',to_jsonb(array['is','was','has been','had been','remains','became','serves as','served as']::text[]),
    'quantifiers',to_jsonb(array['a','an','the','one of the','one of','among the','among']::text[]),
    'numberWords',to_jsonb(array['two','three','four','five','six','seven','eight','nine','ten']::text[]),
    'functionWords',to_jsonb(array['and','or','but','said','says','say','that','by','with','to','for','from','of','at','in','on','as','when','while','after','before','told','tells','asked','according','where','if','because','so','then','also','both']::text[]),
    'nearTokens',4,
    'anchorGap',2,
    'predicates',jsonb_build_array('of','of the','from','from the','leads','heads','chairs','founded','runs','directs','chair of','director of','director at','head of'),
    'grammarVersion','person-attachment-grammar-v2');
$$;

create or replace function public.person_mention_grammar_attachment(p_before text, p_after text, p_anchors text[])
returns text language plpgsql immutable security invoker set search_path=pg_catalog,public as $$
declare lexicon jsonb:=public.person_mention_attachment_lexicon(); b text[]; a text[]; anchors jsonb; appositive boolean;
  close_index integer; open_index integer; first text; is_role boolean; has_anchor boolean; comma integer; end_index integer;
  titles integer; anchor jsonb; copula jsonb; quantifier jsonb; quantifiers jsonb; after_quantifier integer; num integer;
  base integer; gap integer; idx integer; ok boolean; next_index integer; skipped integer; descriptor boolean; k integer;
begin
  b:=public.person_mention_grammar_tokens(coalesce(p_before,''));
  a:=public.person_mention_grammar_tokens(coalesce(p_after,''));
  select coalesce(jsonb_agg(w order by n),'[]'::jsonb) into anchors
    from unnest(coalesce(p_anchors,array[]::text[])) with ordinality u(value,n),
      lateral (select public.person_mention_grammar_words(coalesce(u.value,'')) w) x
    where jsonb_array_length(x.w)>0;
  appositive:=public.person_mention_grammar_apposition(a,anchors);
  if coalesce(a[1],'') in ('s,','s(') then
    close_index:=1;
    while close_index<cardinality(a) and left(a[close_index+1],1)='w' loop close_index:=close_index+1; end loop;
    if close_index>1 then
      first:=a[2];
      is_role:=substring(first from 3) in ('a','an','the') or lexicon->'title' ? substring(first from 3)
        or (substring(first from 2 for 1)='1' and close_index<cardinality(a)
          and exists(select 1 from unnest(a[2:close_index]) t where substring(t from 2 for 1)='0' and substring(t from 3) !~ '^[0-9]+$'));
      if is_role and not appositive then return 'conflict'; end if;
    end if;
  end if;
  if cardinality(b)>0 and b[cardinality(b)]='s,' then
    open_index:=cardinality(b)-2;
    while open_index>=0 and left(b[open_index+1],1)='w' loop open_index:=open_index-1; end loop;
    if cardinality(b)-1>open_index+1 then
      has_anchor:=false;
      for idx in 0..(cardinality(b)-1)-(open_index+1)-1 loop
        if public.person_mention_grammar_anchor_at(b[open_index+2:cardinality(b)-1],idx,anchors) then has_anchor:=true; end if;
      end loop;
      if substring(b[open_index+2] from 3) in ('a','an','the') and not has_anchor then return 'conflict'; end if;
    end if;
  end if;
  for comma in 0..1 loop
    end_index:=cardinality(b)-comma;
    continue when comma=1 and coalesce(b[cardinality(b)],'')<>'s,';
    for titles in 0..3 loop
      exit when titles>0 and not public.person_mention_grammar_is_word(b,end_index-titles,lexicon->'title');
      for anchor in select value from jsonb_array_elements(anchors) loop
        if public.person_mention_grammar_words_at(b,end_index-titles-jsonb_array_length(anchor),anchor) then return 'attached'; end if;
      end loop;
    end loop;
  end loop;
  if appositive then return 'attached'; end if;
  quantifiers:='[[]]'::jsonb||coalesce((select jsonb_agg(public.person_mention_grammar_words(q) order by n)
    from jsonb_array_elements_text(lexicon->'quantifiers') with ordinality x(q,n)),'[]'::jsonb);
  for copula in select public.person_mention_grammar_words(value) from jsonb_array_elements_text(lexicon->'copulas') loop
    continue when not public.person_mention_grammar_words_at(a,0,copula);
    for quantifier in select value from jsonb_array_elements(quantifiers) loop
      after_quantifier:=jsonb_array_length(copula)+jsonb_array_length(quantifier);
      continue when jsonb_array_length(quantifier)>0 and not public.person_mention_grammar_words_at(a,jsonb_array_length(copula),quantifier);
      for num in 0..1 loop
        continue when num=1 and not (public.person_mention_grammar_is_word(a,after_quantifier,null)
          and (substring(a[after_quantifier+1] from 3) ~ '^[0-9]+$' or lexicon->'numberWords' ? substring(a[after_quantifier+1] from 3)));
        base:=after_quantifier+num;
        for titles in 0..2 loop
          exit when titles>0 and not public.person_mention_grammar_is_word(a,base+titles-1,lexicon->'title');
          if public.person_mention_grammar_anchor_at(a,base+titles,anchors) then return 'attached'; end if;
        end loop;
      end loop;
    end loop;
  end loop;
  descriptor:=cardinality(b)>0 and left(b[cardinality(b)],1)='w' and substring(b[cardinality(b)] from 2 for 1)='0'
    and not (lexicon->'functionWords' ? substring(b[cardinality(b)] from 3))
    and not (lexicon->'title' ? substring(b[cardinality(b)] from 3));
  if not descriptor then
    for gap in 1..2 loop
      ok:=true;
      for k in 0..gap-1 loop
        if not public.person_mention_grammar_is_word(a,k,null) or public.person_mention_grammar_cap(a,k) then ok:=false; end if;
      end loop;
      continue when not ok or not ((lexicon->'predicates') ? concat_ws(' ',substring(a[1] from 3),
        case when gap=2 then substring(a[2] from 3) end));
      for anchor in select value from jsonb_array_elements(anchors) loop
        continue when not public.person_mention_grammar_words_at(a,gap,anchor);
        next_index:=gap+jsonb_array_length(anchor); skipped:=0;
        while skipped<2 and public.person_mention_grammar_is_word(a,next_index,null) and not public.person_mention_grammar_cap(a,next_index) loop
          next_index:=next_index+1; skipped:=skipped+1;
        end loop;
        if not (public.person_mention_grammar_cap(a,next_index) and public.person_mention_grammar_cap(a,next_index+1)) then return 'attached'; end if;
      end loop;
    end loop;
  end if;
  return 'none';
end;
$$;

-- CREATE OR REPLACE retains ownership and existing function privileges.
revoke all on function public.person_mention_attachment_lexicon() from public,anon,authenticated;
grant execute on function public.person_mention_attachment_lexicon() to service_role;
revoke all on function public.person_mention_grammar_attachment(text,text,text[]) from public,anon,authenticated;
grant execute on function public.person_mention_grammar_attachment(text,text,text[]) to service_role;

notify pgrst, 'reload schema';
commit;
