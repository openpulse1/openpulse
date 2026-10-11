#!/usr/bin/env python3
"""Exercise metadata guards against PostgreSQL and pgvector in an isolated, networkless container."""
import hashlib
import json
from pathlib import Path
import subprocess
import uuid

ROOT = Path(__file__).resolve().parent.parent
CONTAINER = "openpulse-phase3-enrichment-20261011"


def quote(value):
    return "'" + value.replace("'", "''") + "'"


def main():
    network = subprocess.check_output(["docker", "inspect", "--format", "{{.HostConfig.NetworkMode}}", CONTAINER], text=True).strip()
    if network != "none":
        raise RuntimeError("ISOLATED_CONTAINER_REQUIRED")
    database = "enrichment_test_" + uuid.uuid4().hex
    subprocess.run(["docker", "exec", CONTAINER, "createdb", "-U", "postgres", database], check=True)
    checks = []
    def sql(body, failure=None):
        result = subprocess.run(["docker", "exec", "-i", CONTAINER, "psql", "-X", "-At", "-v", "ON_ERROR_STOP=1", "-U", "postgres", database],
                                input=body, text=True, capture_output=True)
        if failure:
            if result.returncode == 0 or failure not in result.stderr:
                raise AssertionError(f"Expected {failure}: {result.stderr}")
        elif result.returncode:
            raise AssertionError(result.stderr)
        return result.stdout.strip()
    def check(label, condition):
        if not condition:
            raise AssertionError(label)
        checks.append(label)
    try:
        sql("""do $$ begin
          if not exists(select 1 from pg_roles where rolname='anon') then create role anon; end if;
          if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
          if not exists(select 1 from pg_roles where rolname='service_role') then create role service_role bypassrls; end if;
        end $$; alter default privileges in schema public grant all on tables to service_role;""")
        baseline = (ROOT / "supabase/migrations/20260701000001_create_knowledge_chunks.sql").read_text()
        # This fixture never uses coordinates. Preserve all metadata constraints,
        # pgvector storage and FTS; omit the unrelated PostGIS type/index/branch.
        baseline = baseline.replace("geometry(Point, 4326)", "text")
        baseline = baseline.replace("create index if not exists knowledge_chunks_geom_idx\n  on public.knowledge_chunks using gist (geom);", "")
        baseline = baseline.replace("    if new.latitude is not null and new.longitude is not null then\n        new.geom := ST_SetSRID(ST_MakePoint(new.longitude, new.latitude), 4326);\n    end if;", "")
        sql(baseline)
        sql("grant select,insert,update,delete on public.knowledge_chunks to service_role;")
        sql((ROOT / "supabase/migrations/20260814170000_add_canonical_ingestion_staging.sql").read_text())
        sql((ROOT / "supabase/migrations/20261007150128_preserve_canonical_chunk_provenance.sql").read_text())
        manifest, source, derivative, package = "a"*64, "b"*64, "c"*64, "e"*64
        texts = ["NPA citation header\n😀 NPA described police work in Eastern Cape.", "Citation header\nA passage without identified mentions."]
        digest = lambda text: hashlib.sha256(text.encode()).hexdigest()
        source_content = digest("\n\n".join(texts))
        vector = quote("[" + ",".join(["0.1"]*1536) + "]")
        provenance, rows = [], []
        for i, body in enumerate(texts):
            words = len(body.split())
            start = body.index("\n") + 1
            p = {"version": 1, "source_id": "KB-TEST-part-1", "manifest_sha256": manifest,
                 "original_sha256": source, "original_file": "source.pdf", "original_pages": 1,
                 "derivative_sha256": derivative, "derivative_file": "chunks.jsonl", "derivative_pages": 1,
                 "source_content_hash": source_content, "chunk_sha256": digest(body),
                 "page_reference_basis": "original_pdf_physical_page_1_based", "page_start": 1, "page_end": 1,
                 "derivative_page_start": 1, "derivative_page_end": 1, "word_start": 0, "word_end_exclusive": words,
                 "source_url": "https://example.test/source.pdf", "source_author": "IEC", "publication_date": None,
                 "publication_date_state": "unknown", "source_spans": [{"original_page": 1, "derivative_page": 1,
                   "word_start": 0, "word_end_exclusive": words}], "omissions": [], "corrections_sha256": derivative,
                 "corrections": {"source_identity": "KB-TEST", "source_document_id": "KB-TEST",
                   "original_chunk": {"schema_version": "document_record_chunks_v1", "units": [
                     {"start_char": start, "end_char": len(body), "text_sha256": digest(body[start:])}]}}}
            provenance.append(p)
            proof = lambda name: {"start_char": body.index(name, start), "end_char": body.index(name, start)+len(name), "text": name}
            row = {"schema_version": "knowledge_enrichment_mentions_v2", "status": "prepared_for_review",
                   "package_sha256": package, "release_sha256": manifest, "entity_snapshot_sha256": "f"*64,
                   "entity_type_policy_sha256": "d"*64, "unit_id": "KB-TEST-part-1", "source_id": "KB-TEST",
                   "source_identity": "KB-TEST", "source_sha256": source, "content_sha256": digest(body),
                   "chunk_index": i, "source_chunk_index": i, "page_start": 1, "page_end": 1,
                   "content_scope": {"start_char": start, "end_char": len(body), "basis": "prepared_source_units"},
                   "geography_semantics": "passage_mentions_not_scope",
                   "numeric_reliability": {"proposed_score": None, "status": "scoring_policy_required"},
                   "entities": ["NPA"] if i == 0 else [], "people_entities": [], "political_party_entities": [],
                   "organization_entities": ["NPA"] if i == 0 else [],
                   "topic_tags": ["policing_and_criminal_justice"] if i == 0 else [],
                   "province_tags": ["eastern_cape"] if i == 0 else [], "ambiguous_entity_mentions": [],
                   "evidence": {"entities": [{"entity_id": "744d772b-bbe5-4b7a-9e0b-447e00f83d09", "name": "NPA",
                     "type": "political_party", "enrichment_type": "institution", "type_basis": "reviewed_type_policy",
                     "basis": "canonical_name", **proof("NPA")}] if i == 0 else [],
                     "topics": [{"topic": "policing_and_criminal_justice", **proof("police")}] if i == 0 else [],
                     "provinces": [{"province": "eastern_cape", **proof("Eastern Cape")}] if i == 0 else []},
                   "source_classification": {"source_authority": "primary_official", "factual_reliability": "authoritative_record",
                     "basis": "frozen_source_register", "register_sha256": "d"*64, "policy_source_ids": ["KB-TEST"]}}
            rows.append(row)
        live_run, future_run = str(uuid.uuid4()), str(uuid.uuid4())
        def run_header(identifier, title, state):
            return f"""insert into public.knowledge_ingestion_runs(id,source_title,source_root,source_file_path,source_file_hash,
              source_content_hash,expected_chunk_count,parser_version,chunker_version,embedding_model_version,state,promoted_at,provenance_manifest_sha256)
              values('{identifier}',{quote(title)},'repaired','chunks.jsonl','{derivative}','{source_content}',2,
              'prepared_chunks_v1','document_record_chunks_v1','text-embedding-3-small','{state}',
              {'now()' if state == 'promoted' else 'null'},'{manifest}');"""
        sql(run_header(live_run, "Live fixture", "promoted"))
        for i, body in enumerate(texts):
            sql(f"""insert into public.knowledge_chunks(source_title,title,document_type,content,content_hash,chunk_index,total_chunks,embedding,
              ingestion_batch_id,ingestion_version,page_start,page_end,source_provenance)
              values('Live fixture','Live fixture','report',{quote(body)},'{digest(body)}',{i},2,{vector}::vector,
              '{live_run}','prepared_chunks_v1+document_record_chunks_v1',1,1,{quote(json.dumps(provenance[i]))}::jsonb);""")
        sql("insert into public.knowledge_chunks(source_title,document_type,content,chunk_index,total_chunks) values('Retained fixture','report','Untouched retained passage',0,1);")
        migration = next((ROOT / "supabase/migrations").glob('*_knowledge_enrichment_bindings.sql'))
        sql(migration.read_text())
        retained = sql("select to_jsonb(k) from public.knowledge_chunks k where source_title='Retained fixture';")
        protected_query = """select jsonb_agg(to_jsonb(k) - array['enrichment_provenance','entities','people_entities','organization_entities',
          'political_party_entities','topic_tags','province_tags','fts','updated_at'] order by chunk_index)
          from public.knowledge_chunks k where source_title='Live fixture';"""
        protected = sql(protected_query)
        def apply(identifier, payload=rows):
            return f"select public.apply_knowledge_enrichment('{identifier}','{package}',{quote(json.dumps(payload))}::jsonb);"
        sql(apply(live_run, []), "ENRICHMENT_COUNT_MISMATCH"); checks.append("empty package refused")
        sql(apply(live_run, rows[:1]), "ENRICHMENT_COUNT_MISMATCH"); checks.append("partial package refused")
        wrong = json.loads(json.dumps(rows)); wrong[1]["content_sha256"] = "0"*64
        sql(apply(live_run, wrong), "ENRICHMENT_TARGET_BINDING_FAILED"); checks.append("late content drift refused")
        wrong = json.loads(json.dumps(rows)); wrong[0]["evidence"]["entities"][0]["start_char"] += 1
        sql(apply(live_run, wrong), "ENRICHMENT_TARGET_BINDING_FAILED"); checks.append("Unicode evidence offset drift refused")
        wrong = json.loads(json.dumps(rows)); wrong[0]["evidence"]["entities"][0].update(start_char=0,end_char=3)
        sql(apply(live_run, wrong), "ENRICHMENT_TARGET_BINDING_FAILED"); checks.append("real generated header mention excluded")
        wrong = json.loads(json.dumps(rows)); wrong[0]["content_scope"]["start_char"] = 0
        sql(apply(live_run, wrong), "ENRICHMENT_TARGET_BINDING_FAILED"); checks.append("widened source scope excluded")
        sql(apply(live_run, [rows[0], rows[0]]), "ENRICHMENT_TARGET_BINDING_FAILED"); checks.append("duplicate indexes refused")
        check("failed unit leaves every row unenriched", sql("select count(*) from public.knowledge_chunks where enrichment_provenance is not null;") == "0")
        sql("update public.knowledge_chunks set entities=array['Manual review'] where source_title='Live fixture' and chunk_index=1;")
        sql(apply(live_run), "ENRICHMENT_CONFLICT"); checks.append("existing manual tags preserved")
        sql("update public.knowledge_chunks set entities='{}' where source_title='Live fixture';")
        result = json.loads(sql("set role service_role;" + apply(live_run)).splitlines()[-1])
        check("full metadata update succeeds as service role", result["changed"] == 2)
        check("content, vectors, citation provenance and other source fields preserved", sql(protected_query) == protected)
        check("retained row byte identical", sql("select to_jsonb(k) from public.knowledge_chunks k where source_title='Retained fixture';") == retained)
        check("institution routed to organization bucket", sql("select organization_entities::text||'|'||political_party_entities::text from public.knowledge_chunks where source_title='Live fixture' and chunk_index=0;") == "{NPA}|{}")
        check("assessed empty passage retains explicit provenance", sql("select (enrichment_provenance is not null)::text||'|'||entities::text from public.knowledge_chunks where source_title='Live fixture' and chunk_index=1;") == "true|{}")
        check("numeric score and classification unchanged", sql("select count(*) from public.knowledge_chunks where source_title='Live fixture' and source_reliability_score=0.50 and classification_status='review';") == "2")
        replay = json.loads(sql(apply(live_run)))
        check("exact replay makes no updates", replay["changed"] == 0 and replay["already_applied"])
        wrong = json.loads(json.dumps(rows)); wrong[1]["source_classification"]["basis"] = "changed"
        sql(apply(live_run, wrong), "ENRICHMENT_CONFLICT"); checks.append("conflicting metadata does not overwrite review")
        sql("update public.knowledge_chunks set enrichment_provenance=null where source_title='Live fixture';", "ENRICHMENT_CANNOT_BE_DETACHED"); checks.append("provenance cannot be detached")
        sql("update public.knowledge_chunks set content='changed text' where source_title='Live fixture';", "ENRICHMENT_BINDING_FAILED"); checks.append("enriched content drift refused")
        sql(run_header(future_run, "Future fixture", "staging"))
        sql("insert into public.knowledge_chunks(source_title,document_type,content,chunk_index,total_chunks) values('Future fixture','report','Old version survives failed promotion',0,1);")
        for i, body in enumerate(texts):
            sql(f"""insert into public.knowledge_chunk_staging(ingestion_run_id,chunk_index,content,content_hash,embedding,document_type,
              source_url,source_author,page_start,page_end,source_provenance) values('{future_run}',{i},{quote(body)},'{digest(body)}',
              {vector}::vector,'report','https://example.test/source.pdf','IEC',1,1,{quote(json.dumps(provenance[i]))}::jsonb);""")
        sql(f"select public.promote_staged_document('{future_run}');", "ENRICHMENT_REQUIRED"); checks.append("future unenriched promotion refused")
        check("failed promotion preserves old version", sql("select content from public.knowledge_chunks where source_title='Future fixture';") == "Old version survives failed promotion")
        check("staging remains retryable", sql(f"select count(*) from public.knowledge_chunk_staging where ingestion_run_id='{future_run}';") == "2")
        result = json.loads(sql("set role service_role;" + apply(future_run)).splitlines()[-1])
        check("staged metadata can be attached atomically", result["changed"] == 2 and result["target_state"] == "staging")
        sql(f"set role service_role; select public.promote_staged_document('{future_run}');")
        check("future promotion copies assessed metadata", sql("select count(*) from public.knowledge_chunks where source_title='Future fixture' and enrichment_provenance is not null;") == "2")
        check("FTS builds after enrichment", sql("select fts @@ to_tsquery('simple','policing_and_criminal_justice') from public.knowledge_chunks where source_title='Future fixture' and chunk_index=0;") == "t")
        for role in ["anon", "authenticated"]:
            sql(f"set role {role};"+apply(live_run), "permission denied for function apply_knowledge_enrichment")
            checks.append(f"{role} cannot apply metadata")
        check("new functions retain invoker boundary", sql("select count(*) from pg_proc where proname in ('apply_knowledge_enrichment','enforce_knowledge_enrichment','valid_knowledge_enrichment','enrichment_text_array') and not prosecdef and 'search_path=\"\"'=any(proconfig);") == "4")
        print(json.dumps({"status": "isolated_postgres_pgvector_checks_passed", "checks": len(checks), "names": checks,
                          "postgres": sql("show server_version;"), "migration": migration.name,
                          "limits": "PostGIS coordinates omitted; no production database, provider or network access."}))
    finally:
        subprocess.run(["docker", "exec", CONTAINER, "dropdb", "-U", "postgres", database], check=True)


if __name__ == "__main__":
    main()
