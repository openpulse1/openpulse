-- Isolated Task 1 fixture only. NOT RUN until the migration and synthetic scenario writes are authorized.
-- These reads inspect persisted results; the scenario supplies before/after evidence for mutation guarantees.
-- Synthetic results prove mechanics only, not a reviewed real person's acceptance or publication safety.
begin read only;

-- Environment: acceptance_adc80578dbfa486290c383d8bffecc9f, networkless development container.
select current_database() development_database;

-- A: 100 accepted synthetic UUID owners, latest numbered version per identity. Expected: 100, 100, 0.
with expected as (
  select (prefix||'-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid id
  from unnest(array['a7100000','b7100000']) prefix cross join generate_series(1,50) n
), accepted as (select * from public.current_person_binding_versions())
select count(*) expected_owners,count(b.identity_key) accepted_owners,
  count(*) filter(where b.identity_key is null or e.id is null or e.type::text<>'person') missing_or_changed
from expected x left join public.entities e on e.id=x.id
left join accepted b on (b.body->>'entityId')::uuid=x.id;

-- Batch A survives B and refresh; each owner retains one canonical and one reviewed alias. Expected: 100, 100.
select count(*) filter(where surface_kind='canonical') canonical_surfaces,
  count(*) filter(where surface_kind='alias') reviewed_alias_surfaces
from public.current_person_name_surfaces();

-- F: cross-batch canonical/alias collision and identical-name control. Expected: 2 owners for each surface.
select normalized_name,count(distinct identity_key) owners
from public.current_person_name_surfaces()
where normalized_name in ('alexandra ndlovu','sam mokoena') group by normalized_name order by normalized_name;

-- F: no surname-only identity surface is accepted. Expected: 0; full-name controls above must be populated.
select count(*) surname_only_bindings from public.find_entity_register_names(array['ndlovu','mokoena'],null);

-- G: every numbered receipt has its complete immutable binding set. Expected: 3 rows, each 50/50.
select r.id,r.publication_revision,r.manifest->>'versionId' version_id,
  jsonb_array_length(r.manifest->'identities') declared_identities,count(v.identity_key) binding_versions
from public.entity_publication_receipts r left join public.entity_publication_binding_versions v on v.publication_hash=r.id
where r.manifest->>'registerId'='za-verified-people' and r.publication_revision is not null
group by r.id order by r.publication_revision;

-- G: accepted synthetic connections still match persisted source bytes and mention spans. Expected: 2 valid rows.
select c.id,c.identity_key,c.allocation_version_id,
  c.body->>'sourceSha256'=encode(sha256(convert_to(a.content,'UTF8')),'hex') source_hash_matches,
  c.body->>'contentSha256'=encode(sha256(convert_to(o.payload->>'text','UTF8')),'hex') passage_hash_matches,
  substring(o.payload->>'text' from (c.body->>'spanStart')::integer+1
    for (c.body->>'spanEnd')::integer-(c.body->>'spanStart')::integer)=c.body->>'name' span_matches
from public.entity_evidence_connections c join public.entity_discovery_observations o on o.id=c.observation_id
join public.articles a on a.id=split_part(c.source_record_id,':',1)::uuid
where c.source_record_id like 'd7100000-%' order by c.id;

-- F: shared-surface observation is retained internally and has no accepted connection. Expected: 1, 0.
select count(distinct o.id) unresolved_observations,count(c.id) accepted_connections
from public.entity_discovery_observations o left join public.entity_evidence_connections c on c.observation_id=o.id
where o.payload->>'sourceRecordId' like 'd7100000-0000-4000-8000-000000000003:%'
  and o.payload->>'state'='unresolved' and o.payload->'clientVisible'='false'::jsonb;

-- Copied Citizen articles: original retained bytes. Expected: both rows and the baseline hashes.
select id,encode(sha256(convert_to(content,'UTF8')),'hex') content_sha256 from public.articles
where id in ('ceca183b-0ee1-4060-b305-caafe2fe09a8','7bb18ede-3a8b-4558-b784-ea36cd2b72c1') order by id;

commit;
