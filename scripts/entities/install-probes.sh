#!/usr/bin/env bash
# Sourced after the common function and grant helpers.
# Stop on partial migrations. Roles may already exist cluster-wide.
role_exec() {
  printf "exists(select from pg_roles where rolname='%s' and has_function_privilege(oid,to_regprocedure('%s'),'execute'))" "$1" "$2"
}
heads_complete="exists(select from pg_constraint where conrelid=to_regclass('public.entity_m2_fact_versions') and conname='entity_m2_fact_versions_kind_check' and pg_get_constraintdef(oid) like '%institution_head%')
  and $(def_has 'entity_publication_internal.m2_record_key(jsonb,text,uuid,text)' institution_head)
  and $(def_has 'entity_publication_internal.publish_m2(jsonb)' institution_head)
  and $(def_has 'entity_publication_internal.m3_projection_source(text)' institution_head)"
heads_started="exists(select from pg_constraint where conrelid=to_regclass('public.entity_m2_fact_versions') and conname='entity_m2_fact_versions_kind_check' and pg_get_constraintdef(oid) like '%institution_head%')
  or $(def_has 'entity_publication_internal.m2_record_key(jsonb,text,uuid,text)' institution_head)
  or $(def_has 'entity_publication_internal.publish_m2(jsonb)' institution_head)
  or $(def_has 'entity_publication_internal.m3_projection_source(text)' institution_head)"
m4_complete="$(def_has 'public.m4_admit(jsonb)' 'expires_at=excluded.expires_at')
  and $(def_has 'public.m4_admit(jsonb,boolean)' 's.parked')
  and $(role_exec openpulse_m4_admission 'public.m4_admit(jsonb,boolean)')
  and $(granted 'public.m4_decide(jsonb)') and $(granted 'public.m4_admit(jsonb)') and $(granted 'public.m4_enqueue(jsonb)')
  and exists(select from pg_attribute where attrelid=to_regclass('public.entity_m4_seen') and attname='parked' and not attisdropped and attnotnull)
  and to_regclass('public.entity_m4_effective_owners') is not null
  and to_regclass('public.entity_m4_current') is not null
  and exists(select from pg_class where oid=to_regclass('entity_publication_internal.m4_approvals') and relrowsecurity)"
m5_complete="$(def_has 'public.m3_discovery_finish(uuid,text,jsonb)' 'm5_used')
  and $(def_has 'public.m5_stage(jsonb)' 'M5_RANKING_DRIFT')
  and to_regclass('entity_publication_internal.m5_sources') is not null
  and exists(select from pg_attribute where attrelid=to_regclass('public.entity_m5_freezes') and attname='ranking' and not attisdropped)"
for signature in 'm5_stage(jsonb)' 'm5_recheck(text,jsonb)' 'm5_sample(text,jsonb)'; do
  m5_complete+=" and $(role_exec openpulse_m5_backfill "public.$signature") and not $(granted "public.$signature")"
done
for signature in 'm5_context()' 'm5_start(text)' 'm5_page(text,text)' 'm5_held_counts(text)' 'm5_pending(text)' 'm5_frame(text)'; do
  m5_complete+=" and $(granted "public.$signature")"
done
for relation in queue decisions retired changes groups seen unmatched overflow shortlist_rejections; do
  m4_complete+=" and exists(select from pg_class where oid=to_regclass('public.entity_m4_$relation') and relrowsecurity)"
done
for relation in cursor records candidates freezes held daily totals; do
  m5_complete+=" and exists(select from pg_class where oid=to_regclass('public.entity_m5_$relation') and relrowsecurity)"
done
started() {
  printf "exists(select from pg_class where relnamespace in (to_regnamespace('public'),to_regnamespace('entity_publication_internal')) and relname ~ '^(entity_)?%s_') or exists(select from pg_proc where pronamespace in (to_regnamespace('public'),to_regnamespace('entity_publication_internal')) and proname ~ '^%s_')" "$1" "$1"
}
# NULL means partial. A role alone is not a database-local installation marker.
completion() { printf 'case when (%s) then true when (%s) then null else false end' "$1" "$2"; }
# Only a complete installation with the known earlier key check is safe
# to upgrade in place. Other partial states must still stop the run.
m4_previous="($m4_complete) and $(def_has 'public.m4_admit(jsonb)' 'coalesce(jsonb_array_length(keys),0) not between 1 and 2')"
m4_complete+=" and $(def_has 'public.m4_admit(jsonb)' 'if jsonb_array_length(keys)=0 then continue; end if;')
  and $(def_has 'public.m4_admit(jsonb,boolean)' 'else public.m4_admit(batch) end')"
m4_partial="($(started m4)) and not ($m4_previous)"
# The previous complete six-column source view can be extended in place.
# Missing grants or a different shape still require investigation.
m5_view="to_regclass('entity_publication_internal.m5_sources')"
m5_columns="select array_agg(attname::text order by attnum) from pg_attribute where attrelid=$m5_view and attnum>0 and not attisdropped"
m5_previous="($m5_complete) and ($m5_columns)=array['pointer','day','body','article','stamp','digest']"
m5_complete+=" and ($m5_columns)=array['pointer','day','body','article','stamp','digest','inventory_stamp']
  and pg_get_viewdef($m5_view) ~* 'coalesce[(](measured[.])?digest,'"
m5_partial="($(started m5)) and not ($m5_previous)"

tier_started="exists(select from pg_attribute where attrelid=to_regclass('public.articles') and attname in ('length_tier','content_words') and not attisdropped)
  or to_regprocedure('entity_publication_internal.article_words(text)') is not null
  or to_regprocedure('entity_publication_internal.article_tier(integer)') is not null
  or to_regprocedure('entity_publication_internal.set_article_length()') is not null
  or to_regprocedure('public.m3_discovery_claim_tier(uuid,integer)') is not null
  or to_regprocedure('public.m3_discovery_finish_tier(uuid,text,jsonb)') is not null"
tier_complete="(select count(*)=2 from pg_attribute where attrelid=to_regclass('public.articles') and not attisdropped and not attnotnull
  and ((attname='length_tier' and atttypid='text'::regtype) or (attname='content_words' and atttypid='integer'::regtype)))
  and exists(select from pg_constraint where conrelid=to_regclass('public.articles') and conname='articles_length_tier_check')
  and exists(select from pg_trigger where tgrelid=to_regclass('public.articles') and tgname='articles_set_length'
    and tgfoid=to_regprocedure('entity_publication_internal.set_article_length()') and tgenabled in ('O','A'))
  and to_regprocedure('entity_publication_internal.article_words(text)') is not null
  and to_regprocedure('entity_publication_internal.article_tier(integer)') is not null
  and $(role_exec openpulse_discovery_worker 'public.m3_discovery_claim_tier(uuid,integer)')
  and $(role_exec openpulse_discovery_worker 'public.m3_discovery_finish_tier(uuid,text,jsonb)')"
rpc='public.m6_entity_evidence(uuid[],date,date,integer)'
read_started="to_regclass('public.m6_entries_gin') is not null or to_regclass('public.m6_moves') is not null or to_regprocedure('$rpc') is not null"
read_complete="exists(select from pg_index where indexrelid=to_regclass('public.m6_entries_gin') and indisvalid
  and indrelid=to_regclass('public.entity_discovery_v2_mentions') and pg_get_indexdef(indexrelid) like '%jsonb_path_ops%')
  and exists(select from pg_index where indexrelid=to_regclass('public.m6_moves') and indisvalid and indrelid=to_regclass('public.entity_m4_changes'))
  and $(def_has "$rpc" 'from newest q cross join lateral')
  and $(granted "$rpc") and not $(role_exec anon "$rpc") and not $(role_exec authenticated "$rpc")"
jobs="to_regclass('public.entity_research_jobs')"
queue_started="$jobs is not null"
queue_complete="exists(select from pg_class where oid=$jobs and relrowsecurity)
  and (select count(*)=2 from pg_policy where polrelid=$jobs and polname in ('m6_jobs_read','m6_jobs_queue'))
  and has_table_privilege('service_role',$jobs,'select') and has_table_privilege('service_role',$jobs,'insert')
  and not has_table_privilege('anon',$jobs,'select,insert,update,delete')
  and not has_table_privilege('authenticated',$jobs,'select,insert,update,delete')"

INSTALL_MIGRATIONS=(
  "20261215180000_m2_institution_heads.sql|17fba6f49368968cdc2c65717de51e1d4b088f7b5c638a708081b0b45dcbc2ec|$(completion "$heads_complete" "$heads_started")"
  "20261215200000_m4_review.sql|38aa1f28b3d8f0d94603f0b51d9ce5cfceaa6a42e8ad966e3e0c437d47f16571|$(completion "$m4_complete" "$m4_partial")"
  "20261216190000_m5_backfill.sql|bf1237e65663ececebe1c7f0a0ef71c1d59e88c559d9bd192bc24e3c6cc57570|$(completion "$m5_complete" "$m5_partial")"
  "20261217220000_article_length_tier.sql|20aa7d675f9f17f5914c4deea980aa17083fded3ed42469da56cec263c9fef82|$(completion "$tier_complete" "$tier_started")"
  "20261218060000_m6_entity_read.sql|91163b835070a0d0c4484c4db4c3c4c077fcd62a48f0fa22891ea120fc53a4b3|$(completion "$read_complete" "$read_started")"
  "20261218061000_m6_research_queue.sql|4b089b5a5b69e6828dae746f310b54a08f394667527eff6406faedf6653e208a|$(completion "$queue_complete" "$queue_started")"
)
verify_install_pin() {
  local entry file
  for entry in "${INSTALL_MIGRATIONS[@]}"; do
    file=${entry%%|*}
    if [[ $file == "$1" ]]; then
      entry=${entry#*|}
      [[ $(sha256sum "$REPO/supabase/migrations/$file" | cut -d' ' -f1) == "${entry%%|*}" ]] ||
        { echo "$file differs from pinned SHA-256" >&2; return 1; }
      return 0
    fi
  done
}
print_install_probes() {
  local entry rest
  for entry in "${INSTALL_MIGRATIONS[@]}"; do
    verify_install_pin "${entry%%|*}"
    rest=${entry#*|}
    printf '%s|%s\n' "${entry%%|*}" "$(tr '\n' ' ' <<<"${rest#*|}")"
  done
}
