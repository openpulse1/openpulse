#!/usr/bin/env bash
# Use an operator-supplied libpq service. Each statement commits independently.
# Optional positive batch limit lets the operator stop after a measured pilot.
set +x
set -euo pipefail
mode=${1:-plan}
limit=${2:-0}
[[ $mode == plan || $mode == apply ]] || exit 2
[[ $limit =~ ^[0-9]{1,7}$ ]] || exit 2
[[ -n ${PGSERVICE:-} ]] || { echo 'Set PGSERVICE to the approved target.' >&2; exit 2; }
query() {
  PGOPTIONS='-c lock_timeout=3000 -c statement_timeout=60000' \
    psql -XqAtw -v ON_ERROR_STOP=1 -v cursor="$cursor" 2>/dev/null ||
    { echo 'Batch failed. Check target and permissions before resuming.' >&2; exit 1; }
}
cursor=''
start=$(date +%s%3N)
remaining=$(query <<'SQL'
select count(*) from public.articles where length_tier is null;
SQL
)
[[ $remaining =~ ^[0-9]+$ ]] || exit 1
printf 'pending=%d batch_size=2000 pause_ms=250\n' "$remaining"
if [[ $mode == plan ]]; then
  printf 'duration_ms=%d\n' "$(( $(date +%s%3N) - start ))"
  exit 0
fi
printf 'Type yes to apply to the configured service: ' >&2
if ! read -r answer || [[ $answer != yes ]]; then echo 'Cancelled. No writes.' >&2; exit 2; fi
start=$(date +%s%3N)
rows=0
batches=0
while (( remaining && (limit == 0 || batches < limit) )); do
  batch=$(query <<'SQL'
with picked as materialized (
  select id, entity_publication_internal.article_words(content) words
  from public.articles
  where length_tier is null and (:'cursor' = '' or id > nullif(:'cursor','')::uuid)
  order by id limit 2000 for update
), changed as (
  update public.articles a set content_words=p.words,
    length_tier=entity_publication_internal.article_tier(p.words)
  from picked p where a.id=p.id and a.length_tier is null returning a.id
)
select count(*), (select id from picked order by id desc limit 1) from changed;
SQL
)
  IFS='|' read -r n cursor <<< "$batch"
  [[ $n =~ ^[0-9]+$ ]] || exit 1
  (( n )) || break
  rows=$((rows+n))
  batches=$((batches+1))
  printf 'batch=%d rows=%d elapsed_ms=%d\n' "$batches" "$n" "$(( $(date +%s%3N) - start ))"
  (( n == 2000 && (limit == 0 || batches < limit) )) || break
  sleep 0.25
done
printf 'rows=%d batches=%d duration_ms=%d\n' "$rows" "$batches" "$(( $(date +%s%3N) - start ))"
