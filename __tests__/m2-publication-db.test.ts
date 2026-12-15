import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { distinctPeople, reviewedCandidates } from './fixtures/person-identities/m2-name-candidates';
import { cabinetSourceClaim, proposeCabinetPersonId } from '@/lib/entities/m2-cabinet-identity';
import { CABINET_DIRECTORY_URL } from '@/lib/entities/connectors/cabinet';
import { PARLIAMENT_MEMBERS_URL, parseParliamentMembers } from '@/lib/entities/connectors/parliament';
import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';
import { authorityKey, sha256, stableJson } from '@/lib/entities/discovery';
import { M2_PUBLICATION_VERSION, m2PayloadSchema, m2ValidationEvidence, type M2CanonicalSnapshot,
  type M2Row, type M2ValidationEvidence } from '@/lib/entities/m2-publication-contract';
import { commissionPersonAuthorityKey, institutionHeadAuthorityKey, m2ClaimHash, validateM2Publication } from '@/lib/entities/m2-publication-validator';
import { preparePublication, proposeCanonicalId, publicationHash, PUBLICATION_FILES,
  serializePublication } from '@/lib/entities/publication-package';
import { readPoliceCapture } from '../scripts/capture-m2-police-facts';
import { policeParent, prepareM2PoliceFacts } from '../scripts/prepare-m2-police-facts';
import { jsonLiteral, literal } from './fixtures/institution-acceptance/database';

const enabled = process.env.M2_PUBLICATION_DB_TEST === 'isolated-local';
const replays = [
  { label: 'founder closeout', dir: process.env.M2_PUBLICATION_CLOSEOUT_DIR, founderFile: 'founder-decisions.json',
    packageSha256: '5956be6a41b9666df6bd3469f6e829685f0b37433789fa272b5368055e990a3e',
    passed: 512, refused: 75, nameHolds: 9, cabinetHolds: 3, reusedRoster: 20, variants: 13,
    variantCabinet: 12, insertedPeople: 410, reusedPeople: 22, commissionRoles: 0,
    summaryFile: 'closeout-replay.json' },
  { label: 'founder bind', dir: process.env.M2_PUBLICATION_BIND_DIR, founderFile: 'founder-bindings.json',
    packageSha256: '62d18ab4a702a35e56801816268bfd91a8edcb6759e238b793b72288f62d47b4',
    passed: 546, refused: 41, nameHolds: undefined, cabinetHolds: undefined, reusedRoster: 29, variants: 22,
    variantCabinet: 15, insertedPeople: 422, reusedPeople: 40, commissionRoles: 22,
    summaryFile: 'bind-replay.json' },
];
const root = join(__dirname, '..');
const docker = ['/usr/bin/docker', '--host', 'unix:///var/run/docker.sock'] as const;
const container = 'openpulse-m2-publication-' + randomBytes(5).toString('hex');
const template = 'm2_template';
const migration = '20261210110000_m2_entity_publication.sql';
const personId = 'b0000000-0000-4000-8000-000000000001';
const sourceId = 'b0000000-0000-4000-8000-000000000002';
const bodyKey = sha256('synthetic commission');
const term = { effectiveDate: null, departureDate: null };
const officialUrl = 'https://example.invalid/official';
let database = template;
let sequence = 0;
let now: string;
let today: string;

function command(args: string[]) {
  return execFileSync(docker[0], [...docker.slice(1), ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function psqlArgs() {
  return [...docker.slice(1), 'exec', '-i', container, 'psql', '-X', '-qAt', '-U', 'postgres', '-d', database,
    '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=terse', '-v', 'SHOW_CONTEXT=never'];
}

function run(sql: string) {
  const r = spawnSync(docker[0], psqlArgs(), { input: sql, encoding: 'utf8', maxBuffer: 8_000_000 });
  return { status: r.status, output: r.stdout?.trim(), error: r.stderr?.trim() };
}

function db(sql: string) {
  const r = run(sql);
  // Never include SQL input in the failure. It can carry frozen source records.
  if (r.status !== 0) throw new Error(r.error || 'ISOLATED_DATABASE_COMMAND_FAILED');
  return r.output;
}

function census(): M2CanonicalSnapshot {
  return JSON.parse(db('select entity_publication_internal.m2_census()'));
}

function seedCensus(canonical: M2CanonicalSnapshot) {
  db(`insert into public.entities(id,name,slug,type,metadata)
    select id,name,id::text,type::public.entity_type,jsonb_build_object('aliases', aliases,'authorityKeys', "authorityKeys")
    from jsonb_to_recordset(${jsonLiteral(canonical.entities)}) x(id uuid,name text,type text,aliases jsonb,"authorityKeys" jsonb)`);
}

function register(raw: string, capturedAt: string) {
  const collection = parseParliamentMembers(raw, capturedAt);
  const names = collection.snapshot.records.map(r => ({
    identityKey: authorityKey(collection.snapshot.registerId, r.authorityId),
    recordId: r.recordId, normalizedName: normalizeEntityName(r.name),
  }));
  db(`set role service_role; select public.store_entity_register(${jsonLiteral(collection)},${jsonLiteral(names)})`);
  return collection;
}

function provenance(url = officialUrl, locator = 'reviewed fixture record', capturedAt = now, captureSha256 = sha256(url)) {
  return { source: { url, locator, captureSha256, capturedAt, revoked: false }, founderReview: null, dependencies: [] };
}

function office(status: 'acting' | 'suspended' = 'acting', reviewUntil = today): Extract<M2Row, { kind: 'office_fact' }> {
  return { ...provenance(), kind: 'office_fact', data: {
    identity: { authorityKey: null, canonicalId: personId }, personName: 'First Example', office: 'Minister',
    status, ...term, verifiedOn: today, reviewUntil,
  } };
}

function commission(): Extract<M2Row, { kind: 'commission_body' }> {
  return { ...provenance(), kind: 'commission_body', data: {
    identity: { authorityKey: bodyKey, canonicalId: null }, name: 'Example Commission',
  } };
}

function fixture(input: M2Row[], canonical = census(), reviewedOn = today) {
  const evidence: M2ValidationEvidence = { canonical, captures: [], founderDecisions: [] };
  const rows = input.map(row => {
    const claimSha256 = m2ClaimHash(row);
    const decisionSha256 = sha256(stableJson([claimSha256, reviewedOn]));
    evidence.founderDecisions.push({ decisionSha256, reviewedOn, claimSha256 });
    const { url, captureSha256, capturedAt, revoked } = row.source;
    if (url && captureSha256 && capturedAt) {
      const receipt = evidence.captures.find(capture => capture.captureSha256 === captureSha256);
      if (receipt) receipt.claims.push(claimSha256);
      else {
        const officialKind = row.kind === 'matter_candidate' ? 'authoritative_matter_anchor' : 'official_record';
        const kind = row.kind === 'cabinet_entry' || row.kind === 'roster_link' ? 'directory' : officialKind;
        evidence.captures.push({ url, captureSha256, capturedAt, revoked, claims: [claimSha256], kind });
      }
    }
    return { ...row, founderReview: { decisionSha256, reviewedOn } };
  });
  return { rows, evidence };
}

function request(rows: M2Row[], validation: M2ValidationEvidence, parent?: string, matterSources = {}) {
  const expected_canonical_json = stableJson(validation.canonical);
  const payload = { version: M2_PUBLICATION_VERSION, canonicalSnapshotSha256: sha256(expected_canonical_json), rows };
  const package_json = stableJson(payload);
  const evidence_json = stableJson({ validation, matterSources });
  const packageSha256 = sha256(package_json);
  const manifest = { version: M2_PUBLICATION_VERSION, packageSha256, evidenceSha256: sha256(evidence_json),
    parentPackageSha256: parent ?? packageSha256 };
  return { manifest, package_json, evidence_json, expected_canonical_json };
}

type Request = ReturnType<typeof request>;

function approve({ manifest }: Request) {
  db(`insert into public.entity_m2_publication_approvals values (${literal(manifest.packageSha256)},
    ${literal(manifest.parentPackageSha256)},${literal(manifest.evidenceSha256)})`);
}
const invoke = (p: Request) => `select public.publish_entity_publication(${jsonLiteral(p)});`;
const apply = (p: Request) => JSON.parse(db('set role service_role; ' + invoke(p)));
const state = () => JSON.parse(db(`select jsonb_build_object('entities',(select count(*) from public.entities),
  'receipts',(select count(*) from public.entity_publication_receipts),
  'bindingVersions',(select count(*) from public.entity_publication_binding_versions),
  'versions',(select count(*) from public.entity_m2_fact_versions),'heads',(select count(*) from public.entity_m2_fact_heads),
  'dependencies',(select count(*) from public.entity_dependencies),'queue',(select count(*) from public.entity_reevaluation_queue))`));

function refused(p: Request, code: string) {
  const before = state();
  const result = run('set role service_role; ' + invoke(p));
  expect(result.status).not.toBe(0);
  expect(result.error).toContain(code);
  expect(state()).toEqual(before);
}

function replayPoliceFacts(parent: Request, admission: ReturnType<typeof m2PayloadSchema.parse>,
  parentEvidence: M2ValidationEvidence, captureDir: string, outputDir: string) {
  const canonical = census();
  const before = state();
  const parentBatch = m2PayloadSchema.parse(JSON.parse(parent.package_json));
  const keys = ['acting', 'suspended'] as const;
  const captures = keys.flatMap(key => existsSync(join(captureDir, key + '.receipt.json')) ? [readPoliceCapture(captureDir, key)] : []);
  const candidate = prepareM2PoliceFacts({ admission, parentBatch, parentEvidence, canonical, captures,
    checkedAt: new Date().toISOString() });
  expect(parent.manifest.packageSha256).toBe(policeParent.packageSha256);
  expect(before).toMatchObject({ receipts: 1, heads: policeParent.rows, versions: policeParent.rows });
  expect(candidate.audit).toMatchObject({ passed: captures.length, refused: keys.length - captures.length });
  expect(candidate.audit.rows.filter(row => row.verdict === 'refused').every(row => row.codes.join() === 'CAPTURE_MISSING')).toBe(true);
  const write = (file: string, data: unknown) =>
    writeFileSync(join(outputDir, file), JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  write('post-parent-census.json', canonical);
  write('captures.json', captures);
  write('admission-package.json', { packageSha256: candidate.packageSha256, payload: candidate.payload });
  let receipt = null;
  if (candidate.request) {
    approve(candidate.request);
    receipt = apply(candidate.request);
    expect(receipt).toMatchObject({ replayed: false, result: { entitiesInserted: 0, bindingsInserted: 0,
      byKind: { office_fact: { inserted: 2, corrected: 0, reused: 0 } } } });
    const after = state();
    expect(after).toEqual({ ...before, receipts: 2, heads: policeParent.rows + 2, versions: policeParent.rows + 2 });
    expect(apply(candidate.request)).toEqual({ ...receipt, replayed: true });
    expect(state()).toEqual(after);
    write('request.json', candidate.request);
  } else {
    expect(state()).toEqual(before);
  }
  write('replay.json', { parentPackageSha256: policeParent.packageSha256, packageSha256: candidate.packageSha256,
    canonicalSnapshotSha256: candidate.payload.canonicalSnapshotSha256, before, after: state(), verdict: candidate.audit, receipt });
}

describe.skipIf(!enabled)('Milestone 2 publication in a disposable Postgres database', { timeout: 120_000 }, () => {
  beforeAll(() => {
    command(['run', '-d', '--pull=never', '--rm', '--network', 'none', '--name', container,
      '--tmpfs', '/var/lib/postgresql/data', '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
      'postgres:17-alpine', '-c', 'listen_addresses=', '-c', 'fsync=off', '-c', 'synchronous_commit=off']);
    for (let attempt = 0; attempt < 120; attempt++) {
      try {
        command(['exec', container, 'pg_isready', '-q', '-U', 'postgres']);
        command(['exec', container, 'createdb', '-U', 'postgres', template]);
        break;
      } catch { execFileSync('/usr/bin/sleep', ['0.25']); }
    }
    const fixture = (file: string) => readFileSync(join(__dirname, 'fixtures/rehearsal-checks', file), 'utf8');
    db(fixture('base.sql'));
    db("alter type public.entity_type rename value 'party' to 'political_party'; grant update on public.entities to service_role");
    const migrations = readdirSync(join(root, 'supabase/migrations')).filter(file => file.endsWith('.sql')
      && file >= '20261011235649_entity_discovery_internal_staging.sql'
      && file <= '20261120090000_entity_identity_predicate_scope.sql'
      && !['20261107010000_narrative_one_active_shift.sql', '20261119090000_scheduler_source_health.sql'].includes(file)).sort();
    for (const file of migrations) db(readFileSync(join(root, 'supabase/migrations', file), 'utf8'));
    db(fixture('policies.sql'));
    db(readFileSync(join(root, 'supabase/migrations', migration), 'utf8'));
    db(`create role authenticator;
      create function openpulse_data_api_guard() returns void language sql as 'select null::void';
      create table official_document_versions(source_key text,native_id text,raw_sha256 text,metadata_sha256 text,
        download_reference text,parser_version text,extraction_status text,pages jsonb,metadata jsonb);`);
    for (const file of ['20261209100000_m3_discovery_worker.sql', '20261215180000_m2_institution_heads.sql']) {
      db(readFileSync(join(root, 'supabase/migrations', file), 'utf8'));
    }
    now = new Date(Date.now() - 60_000).toISOString();
    today = db("select (clock_timestamp() at time zone 'Africa/Johannesburg')::date");
  }, 120_000);

  beforeEach(() => {
    database = 'm2_case_' + ++sequence;
    command(['exec', container, 'createdb', '-U', 'postgres', '-T', template, database]);
  });

  afterAll(() => {
    try { command(['rm', '-f', container]); } catch { /* the disposable container already exited */ }
  });

  function seedPerson() {
    seedCensus({ entities: [{ id: personId, name: 'First Example', type: 'person', aliases: [], authorityKeys: [] }],
      anchors: [], revisions: [] });
  }

  function headRequest(personName: string, options: {
    existing?: boolean; target?: M2CanonicalSnapshot['revisions'][number];
    distinctFrom?: { canonicalId: string; reason: string }[]; badSnapshot?: boolean;
  } = {}) {
    const identity = options.existing ? { canonicalId: personId, authorityKey: null }
      : { canonicalId: null, authorityKey: institutionHeadAuthorityKey('siu', personName) };
    const head: M2Row = { ...provenance('https://www.siu.org.za/'), kind: 'institution_head', data: {
      bodyKey: 'siu', headTitle: 'Head', identity, personName, status: options.target ? 'substantive' : 'acting',
      ...term, verifiedOn: today, reviewUntil: today,
    } };
    const claimSha256 = m2ClaimHash(head);
    const rows: M2Row[] = [head];
    if (options.target) rows.push({ ...provenance(), kind: 'correction', data: { action: 'supersede',
      target: options.target, reason: 'Substantive appointment', replacementClaimSha256: claimSha256 } });
    const f = fixture(rows);
    const personIdentity = { kind: options.existing ? 'existing_person' as const : 'new_person' as const,
      reviewedBy: 'founder' as const, reviewedOn: today, sourceClaimSha256: claimSha256, claimSha256, identity,
      canonicalSnapshotSha256: sha256(options.badSnapshot ? 'stale' : stableJson(f.evidence.canonical)),
      ...(options.distinctFrom && { distinctFrom: options.distinctFrom }) };
    const receipt = { claimSha256, reviewedOn: today, personIdentity };
    const decisionSha256 = sha256(stableJson(receipt));
    f.evidence.founderDecisions[0] = { ...receipt, decisionSha256 };
    f.rows[0].founderReview = { reviewedOn: today, decisionSha256 };
    const p = request(f.rows, f.evidence);
    const offline = validateM2Publication({ packageSha256: p.manifest.packageSha256, payload: JSON.parse(p.package_json) },
      { expectedPackageSha256: p.manifest.packageSha256, evidence: f.evidence, checkedAt: new Date().toISOString() });
    approve(p);
    return { p, offline, claimSha256 };
  }

  it('creates an acting head once and supersedes the office without losing either person', () => {
    const first = headRequest('Asha Example');
    expect(first.offline.passed).toBe(1);
    expect(apply(first.p).result.entitiesInserted).toBe(1);
    const after = state();
    expect(apply(first.p).replayed).toBe(true);
    expect(state()).toEqual(after);
    const key = institutionHeadAuthorityKey('siu', 'Asha Example');
    expect(census().entities).toMatchObject([{ id: proposeCanonicalId(key), authorityKeys: [key], type: 'person' }]);
    const target = census().revisions[0];
    expect(target.versionSha256).toBe(first.claimSha256);
    const successor = headRequest('Ben Sample', { target });
    expect(successor.offline.passed).toBe(2);
    expect(apply(successor.p).result.entitiesInserted).toBe(1);
    expect(census().entities).toHaveLength(2);
    expect(census().revisions).toContainEqual({ recordKey: target.recordKey, versionSha256: successor.claimSha256 });
    expect(db("select string_agg(office_status,',' order by office_status) from entity_m2_fact_versions where kind='institution_head'"))
      .toBe('acting,in_office');
    const nextId = proposeCanonicalId(institutionHeadAuthorityKey('siu', 'Ben Sample'));
    expect(JSON.parse(db(`select entity_publication_internal.m3_projection_source('${successor.p.manifest.packageSha256}')`))
      .facts).toMatchObject([{ id: nextId, row: { kind: 'institution_head' } }]);
  });

  it('requires a founder explanation for each census match and binds it to the decision hash', () => {
    seedPerson();
    const duplicate = headRequest('First Example');
    expect(duplicate.offline.byCode).toEqual({ CANONICAL_NAME_CANDIDATE: 1 });
    refused(duplicate.p, 'CANONICAL_NAME_CANDIDATE');
    const explained = headRequest('First Example', { distinctFrom: [
      { canonicalId: personId, reason: 'The appointment record distinguishes the two professionals by career history.' },
    ] });
    expect(explained.offline.passed).toBe(1);
    expect(apply(explained.p).result.entitiesInserted).toBe(1);
    expect(census().entities).toHaveLength(2);
  });

  it('refuses a stale identity decision and reuses an existing parliamentary identity', () => {
    seedCensus({ entities: [{ id: personId, name: 'First Example', type: 'person', aliases: [],
      authorityKeys: [sha256('parliament member')] }], anchors: [], revisions: [] });
    const stale = headRequest('Another Person', { badSnapshot: true });
    expect(stale.offline.refused).toBe(1);
    refused(stale.p, 'M2_PERSON_DECISION_MISMATCH');
    const existing = headRequest('First Example', { existing: true });
    expect(existing.offline.passed).toBe(1);
    expect(apply(existing.p).result.entitiesInserted).toBe(0);
    expect(db("select canonical_id from entity_m2_fact_versions where kind='institution_head'")).toBe(personId);
  });

  it('binds a reviewed head to an existing person and refuses a mismatched institution', () => {
    seedPerson();
    const head: M2Row = { ...provenance('https://www.siu.org.za/'), kind: 'institution_head', data: {
      bodyKey: 'siu', headTitle: 'Head', identity: { canonicalId: personId, authorityKey: null },
      personName: 'First Example', status: 'acting', ...term, verifiedOn: today, reviewUntil: today,
    } };
    const stale = fixture([{ ...head, source: { ...head.source,
      capturedAt: new Date(Date.now() - 168 * 3600000).toISOString() } }]);
    const old = request(stale.rows, stale.evidence);
    approve(old);
    refused(old, 'M2_CAPTURE_STALE');
    for (const valid of [false, true]) {
      const f = fixture([{ ...head, data: { ...head.data, headTitle: valid ? 'Head' : 'Chairperson' } }]);
      const p = request(f.rows, f.evidence);
      const result = validateM2Publication({ packageSha256: p.manifest.packageSha256, payload: JSON.parse(p.package_json) },
        { expectedPackageSha256: p.manifest.packageSha256, evidence: f.evidence, checkedAt: new Date().toISOString() });
      expect(result.refused).toBe(valid ? 0 : 1);
      approve(p);
      if (!valid) refused(p, 'M2_HEAD_SOURCE_INVALID');
      else {
        expect(apply(p).result).toMatchObject({ entitiesInserted: 0, byKind: { institution_head: { inserted: 1 } } });
        expect(apply(p).replayed).toBe(true);
        expect(JSON.parse(db(`select entity_publication_internal.m3_projection_source('${p.manifest.packageSha256}')`))
          .facts).toMatchObject([{ id: personId, row: { kind: 'institution_head' } }]);
      }
    }
  });

  it('applies one batch and recovers the immutable receipt with zero new rows', () => {
    seedPerson();
    const f = fixture([office(), commission()]);
    const p = request(f.rows, f.evidence);
    approve(p);
    const first = apply(p);
    expect(first).toMatchObject({ version: M2_PUBLICATION_VERSION, replayed: false, result: {
      entitiesInserted: 1, byKind: { office_fact: { inserted: 1, reused: 0, corrected: 0 }, commission_body: { inserted: 1 } },
    } });
    expect(state()).toMatchObject({ receipts: 1, versions: 2, heads: 2, entities: 2 });
    expect(db("select count(*) from public.entity_m2_fact_versions where office_status = 'acting' and review_until is not null")).toBe('1');
    const after = state();
    const read = () => JSON.parse(db(`set role service_role; select public.get_publication_receipt(${literal(p.manifest.packageSha256)})`));
    expect(apply(p)).toEqual({ ...first, replayed: true });
    expect(read()).toEqual({ ...first, replayed: true });
    expect(state()).toEqual(after);
    refused({ ...p, manifest: { ...p.manifest, parentPackageSha256: sha256('changed parent') } }, 'PUBLICATION_REPLAY_CONFLICT');
  });

  it('keeps the original M1 publication and receipt keys through the shared RPC', () => {
    const raw = readFileSync(join(__dirname, 'fixtures/entity-publication/minimal-capture.html'), 'utf8');
    const collection = register(raw, now);
    const { sourceUrl, sourceSha256, snapshotSha256, retrievedAt, revoked } = collection.receipt;
    const publication = preparePublication({ registerCaptures: [{ raw, sourceUrl, sourceSha256, snapshotSha256, retrievedAt, revoked }],
      canonicalEntities: [], implementationSha256: sha256('M1 database regression') });
    const hash = publicationHash(publication);
    const outputs = serializePublication(publication);
    const p = { publicationHash: hash, manifest: publication.manifest, canonicalJson: '[]', collection,
      files: Object.fromEntries(PUBLICATION_FILES.map(file => [file, outputs.get(file)])) };
    const sql = `set role service_role; select public.publish_entity_publication(${jsonLiteral(p)})`;
    const receipt = JSON.parse(db(sql));
    expect(receipt).toEqual({ id: hash, publicationHash: hash, manifest: publication.manifest, replayed: false,
      entitiesInserted: 2, bindingsInserted: 2, bindingsReused: 0, connectionsInserted: 0, createdAt: expect.any(String) });
    expect(JSON.parse(db(sql))).toEqual({ ...receipt, replayed: true });
    expect(JSON.parse(db(`set role service_role; select public.get_publication_receipt(${literal(hash)})`)))
      .toEqual({ ...receipt, replayed: true });
    expect(state()).toMatchObject({ receipts: 1, versions: 0, bindingVersions: 2 });
  });

  it('recovers the receipt after SAST review expiry without evaluating any new writes', () => {
    seedPerson();
    // Only this disposable case replaces the clock calls in the installed RPC.
    // The same SQL runs before and after midnight with an unchanged request.
    const functionName = 'entity_publication_internal.publish_m2(jsonb)';
    db(`create table public.test_clock (at timestamptz not null);
      insert into public.test_clock values ((${literal(today)}::date + time '23:59') at time zone 'Africa/Johannesburg');
      do $clock$ begin execute replace(pg_get_functiondef('${functionName}'::regprocedure),
        'checked_at := clock_timestamp();', 'select at into checked_at from public.test_clock;'); end $clock$;`);
    const f = fixture([office()]);
    const p = request(f.rows, f.evidence);
    approve(p);
    const first = apply(p);
    const after = state();
    db("update public.test_clock set at = at + interval '2 minutes'");
    expect(apply(p)).toEqual({ ...first, replayed: true });
    expect(state()).toEqual(after);
    const later = fixture([{ ...office(), source: { ...office().source, locator: 'new review candidate' } }]);
    const newRequest = request(later.rows, later.evidence);
    approve(newRequest);
    refused(newRequest, 'M2_REVIEW_EXPIRED');
  });

  it('refuses an unapproved, revoked, or changed-census request atomically', () => {
    seedPerson();
    const f = fixture([office()]);
    const p = request(f.rows, f.evidence);
    refused(p, 'M2_APPROVAL_MISSING');
    approve(p);
    db(`insert into public.entity_m2_publication_revocations values ('capture',${literal(f.rows[0].source.captureSha256!)})`);
    refused(p, 'M2_CAPTURE_REVOKED');
    db(`update public.entities set metadata = '{"aliases":["Changed alias"]}' where id = '${personId}'`);
    refused(p, 'M2_CANONICAL_CHANGED');
  });

  it('rejects the whole batch for a stale directory capture, an identity gap or a held label', () => {
    seedPerson();
    const cabinet: Extract<M2Row, { kind: 'cabinet_entry' }> = { kind: 'cabinet_entry',
      ...provenance(CABINET_DIRECTORY_URL), data: {
        name: 'First Example', parliamentKey: null, matchType: null, listedOffice: 'minister',
        office: null, portfolio: null, hold: 'PORTFOLIO_MISSING', ...term,
      } };
    const stale = { ...cabinet, source: { ...cabinet.source, capturedAt: new Date(Date.parse(now) - 7 * 86400_000).toISOString() } };
    const exact = { ...cabinet, data: { ...cabinet.data, office: 'minister' as const, portfolio: 'Examples', hold: null } };
    for (const [row, code] of [[stale, 'M2_CAPTURE_STALE'], [cabinet, 'M2_CABINET_LABEL_HOLD'], [exact, 'M2_CABINET_IDENTITY_GAP']] as const) {
      const f = fixture([commission(), row]);
      const p = request(f.rows, f.evidence);
      approve(p);
      refused(p, code);
    }
  });

  it('allows one concurrent ownership claim and refuses the loser on census drift', async () => {
    const initial = census();
    const first = fixture([commission()], initial);
    const second = fixture([{ ...commission(), data: { ...commission().data, name: 'Different Commission' } }], initial);
    const a = request(first.rows, first.evidence);
    const b = request(second.rows, second.evidence);
    approve(a); approve(b);
    // A owns the transaction lock while B attempts its different claim.
    const handle = spawn(docker[0], psqlArgs());
    let output = '';
    let submitted = false;
    const attempted = new Promise<ReturnType<typeof run>>((resolve, reject) => {
      handle.on('error', reject);
      handle.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        if (!submitted && output.includes('first_ready')) {
          submitted = true;
          const waiter = spawn(docker[0], psqlArgs());
          let error = '';
          waiter.stderr.on('data', (part: Buffer) => { error += part.toString(); });
          waiter.stdout.resume();
          waiter.on('error', reject);
          waiter.on('close', status => resolve({ status, error, output: '' }));
          waiter.stdin.end('set role service_role; ' + invoke(b));
        }
      });
      handle.on('close', status => {
        if (status !== 0 || !submitted) reject(new Error('FIRST_PUBLICATION_FAILED'));
      });
    });
    handle.stderr.resume();
    handle.stdin.end("begin;set role service_role;" + invoke(a) + "select 'first_ready';select pg_sleep(1);commit;");
    const loser = await attempted;
    expect(loser.status).not.toBe(0);
    expect(loser.error).toContain('M2_CANONICAL_CHANGED');
    expect(state()).toMatchObject({ entities: 1, versions: 1, receipts: 1 });
  });

  it('supersedes an exact head, queues its dependents, and preserves both historical rows and the marker', () => {
    seedPerson();
    const original = fixture([office()]);
    const p = request(original.rows, original.evidence);
    approve(p); apply(p);
    const snapshot = census();
    const target = snapshot.revisions[0];
    const next = office('suspended');
    const correction: M2Row = { ...provenance(), kind: 'correction', data: { action: 'supersede', target,
      reason: 'Reviewed correction', replacementClaimSha256: m2ClaimHash(next) } };
    db(`insert into public.entity_dependencies(dependent_kind,dependent_id,depends_on_kind,depends_on_id)
      values ('brief','fixture-brief','fact',${literal(target.versionSha256)}),
             ('summary','fixture-summary','source_record','fixture-unrelated')`);
    const f = fixture([correction, next], snapshot);
    const approved = request(f.rows, f.evidence);
    approve(approved);
    expect(apply(approved)).toMatchObject({ result: { byKind: { correction: { corrected: 1 } }, dependentsQueued: 1 } });
    const exported = JSON.parse(db(readFileSync(join(root, 'scripts/m2-canonical-snapshot.sql'), 'utf8')));
    expect(exported.revisions).toEqual([{ recordKey: target.recordKey, versionSha256: m2ClaimHash(next) }]);
    expect(exported).toEqual(census());
    expect(state()).toMatchObject({ versions: 3, heads: 1, queue: 1 });
    expect(db("select office_status from public.entity_m2_fact_versions where office_status is not null order by office_status"))
      .toBe('acting\nsuspended');
    expect(db("select dependent_id from public.entity_reevaluation_queue")).toBe('fixture-brief');
  });

  it('stores a separately proven anchored matter and typed participant through store_matter', () => {
    seedPerson();
    const body = proposeCanonicalId(bodyKey);
    const sourceText = 'First Example testified before the commission.';
    db(`insert into public.knowledge_chunks(id,title,content) values ('${sourceId}','Fixture',${literal(sourceText)})`);
    const matter: Extract<M2Row, { kind: 'matter_candidate' }> = { ...provenance(officialUrl + '/inquiry'), kind: 'matter_candidate',
      data: { title: 'Example inquiry', reviewReference: 'reviewed inquiry', body, canonicalId: null,
        anchor: { issuingAuthority: 'Example commission', jurisdiction: 'national', recordType: 'inquiry', reference: 'Example inquiry' } } };
    const participant: M2Row = { ...provenance(officialUrl + '/testimony'), kind: 'commission_participant', data: {
      body, name: 'First Example', identity: { canonicalId: personId, authorityKey: null }, roleAsStated: 'Witness',
    } };
    const unanchored = fixture([commission(), { ...matter, data: { ...matter.data, anchor: null } }]);
    const invalid = request(unanchored.rows, unanchored.evidence);
    approve(invalid);
    refused(invalid, 'M2_MATTER_ANCHOR_REQUIRED');
    const f = fixture([commission(), participant, matter]);
    const source = { source_identity: 'knowledge_chunks', source_record_id: sourceId, source_sha256: sha256(sourceText) };
    const p = request(f.rows, f.evidence, undefined, { [m2ClaimHash(matter)]: {
      ...source, captureSha256: matter.source.captureSha256, participants: [{
        ...source, claimSha256: m2ClaimHash(participant), captureSha256: participant.source.captureSha256,
        role: 'witness', level: 'confirmed', span_start: 0, span_end: 13,
      }],
    } });
    const otherMatter = { ...matter, data: { ...matter.data, reviewReference: 'Alternate approved reference' } };
    const invalidFixture = fixture([commission(), participant, otherMatter]);
    const invalidSpan = request(invalidFixture.rows, invalidFixture.evidence, undefined, { [m2ClaimHash(otherMatter)]: {
      ...source, captureSha256: otherMatter.source.captureSha256, participants: [{
        ...source, claimSha256: m2ClaimHash(participant), captureSha256: participant.source.captureSha256,
        role: 'witness', level: 'confirmed', span_start: 0, span_end: sourceText.length + 1,
      }],
    } });
    approve(invalidSpan);
    refused(invalidSpan, 'MATTER_PARTICIPANT_SPAN_INVALID');
    expect(db('select count(*) from public.entity_matter_anchors')).toBe('0');
    approve(p); apply(p);
    expect(db("select count(*) from public.entity_matter_anchors")).toBe('1');
    expect(db("select count(*) from public.entity_matter_participants where role = 'witness'")).toBe('1');
    expect(state()).toMatchObject({ versions: 3, receipts: 1 });
  });

  it('guards new roster people and appends an official alias only on reviewed reuse', () => {
    const names = [...reviewedCandidates, ...distinctPeople];
    const entities = names.map(([, name]) => ({ id: proposeCanonicalId(sha256('census:' + name)),
      name, aliases: [], authorityKeys: [], type: 'person' as const }));
    seedCensus({ entities, anchors: [], revisions: [] });
    const archive = JSON.stringify({ members: names.map(([full_name], index) => ({
      id: index + 1, full_name, party: 'Example Party', province: 'Gauteng', national: 1,
    })) }).replaceAll('&', '&amp;').replaceAll('"', '&quot;');
    const raw = `<h1>All Members</h1><group-details members="${archive}" member-count="${names.length}"></group-details>`;
    const capture = register(raw, now);
    const snapshot = census();
    const rows = names.map(([name], index): M2Row => ({
      kind: 'roster_link', ...provenance(PARLIAMENT_MEMBERS_URL, name, now, capture.receipt.sourceSha256), data: {
        identity: { authorityKey: authorityKey(capture.snapshot.registerId, String(index + 1)), canonicalId: null },
        officialName: name, rosterName: name, house: 'National Assembly', party: 'Example Party', matchTier: 'exact',
      },
    }));
    for (const row of rows.slice(0, reviewedCandidates.length)) {
      const f = fixture([row], snapshot);
      const p = request(f.rows, f.evidence);
      approve(p);
      refused(p, 'CANONICAL_NAME_CANDIDATE');
    }
    const f = fixture(rows, snapshot);
    f.evidence.identityReuse = f.rows.slice(0, reviewedCandidates.length).map((row, index) => {
      if (row.kind !== 'roster_link' || !row.data.identity.authorityKey) throw new Error('BAD_ROSTER_FIXTURE');
      return { authorityKey: row.data.identity.authorityKey, entityId: entities[index].id, reviewedBy: 'founder',
        reviewedOn: today, claimSha256: m2ClaimHash(row), canonicalSnapshotSha256: sha256(stableJson(snapshot)) };
    });
    const p = request(f.rows, f.evidence);
    approve(p);
    expect(apply(p)).toMatchObject({ result: { entitiesInserted: distinctPeople.length, bindingsInserted: names.length } });
    const after = census();
    for (const [index, [alias, name]] of reviewedCandidates.entries()) {
      expect(after.entities.find(entity => entity.id === entities[index].id)).toMatchObject({ name, aliases: [alias] });
    }
    const body = JSON.parse(db('select body from public.entity_authority_bindings where entity_id = ' + literal(entities[0].id)));
    const actor = run(`begin; set role service_role; select set_config('openpulse.m2_reviewed_binding',
      ${literal(body.id + ':' + body.versionId)}, true); select public.validate_entity_authority_binding(${jsonLiteral(body)})`);
    expect(actor.error).toContain('CANONICAL_AUTHORITY_PROOF_REQUIRED');
  });

  it('supersedes a Commission role on the body, person and role-type key', () => {
    seedPerson();
    const body = proposeCanonicalId(bodyKey);
    const role: Extract<M2Row, { kind: 'commission_participant' }> = { ...provenance(), kind: 'commission_participant',
      data: { body, name: 'First Example', roleAsStated: 'Witness', identity: { canonicalId: personId, authorityKey: null } } };
    const f = fixture([commission(), role]);
    const p = request(f.rows, f.evidence);
    approve(p); apply(p);
    const key = sha256(stableJson([bodyKey, personId, role.kind]));
    const target = { recordKey: key, versionSha256: m2ClaimHash(role) };
    expect(census().revisions).toContainEqual(target);
    const replacement = { ...role, data: { ...role.data, roleAsStated: 'Witness with updated duties' } };
    const correction: M2Row = { ...provenance(), kind: 'correction', data: { action: 'supersede', target,
      reason: 'Reviewed role update', replacementClaimSha256: m2ClaimHash(replacement) } };
    const revised = fixture([commission(), replacement, correction]);
    const q = request(revised.rows, revised.evidence);
    const offline = validateM2Publication({ packageSha256: q.manifest.packageSha256, payload: JSON.parse(q.package_json) },
      { expectedPackageSha256: q.manifest.packageSha256, evidence: revised.evidence, checkedAt: new Date().toISOString() });
    expect(offline).toMatchObject({ passed: 3, refused: 0 });
    approve(q); apply(q);
    expect(census().revisions).toContainEqual({ recordKey: key, versionSha256: m2ClaimHash(replacement) });
    expect(db("select count(*) from public.entity_m2_fact_versions where kind = 'commission_participant'")).toBe('2');
  });

  it('guards an approved new Cabinet person against an existing name variant', () => {
    const [name, existing] = reviewedCandidates[8];
    seedCensus({ entities: [{ id: personId, name: existing, aliases: [], authorityKeys: [], type: 'person' }], anchors: [], revisions: [] });
    const profile = 'https://www.gov.za/about-government/contact-directory/example';
    const canonicalId = proposeCabinetPersonId(profile);
    const row: Extract<M2Row, { kind: 'cabinet_entry' }> = { ...provenance(CABINET_DIRECTORY_URL, profile), kind: 'cabinet_entry',
      data: { name, canonicalId, parliamentKey: null, matchType: 'founder', office: 'minister', listedOffice: 'minister',
        portfolio: 'Examples', hold: null, ...term } };
    const f = fixture([row]);
    const claimSha256 = m2ClaimHash(row);
    const cabinetIdentity = { kind: 'new_person' as const, reviewedOn: today, reviewedBy: 'founder' as const, profile,
      claimSha256: cabinetSourceClaim(row), canonicalSnapshotSha256: sha256(stableJson(census())), proposedId: canonicalId };
    const decisionSha256 = sha256(stableJson(cabinetIdentity));
    f.evidence.captures[0].claims = [cabinetSourceClaim(row)];
    f.evidence.founderDecisions[0] = { claimSha256, reviewedOn: today, decisionSha256, cabinetIdentity };
    f.rows[0].founderReview = { reviewedOn: today, decisionSha256 };
    const p = request(f.rows, f.evidence);
    approve(p);
    refused(p, 'CANONICAL_NAME_CANDIDATE');
  });

  it('guards a new Commission person even when the role and person are both approved', () => {
    const [name, existing] = reviewedCandidates[0];
    seedCensus({ entities: [{ id: personId, name: existing, aliases: [], authorityKeys: [], type: 'person' }], anchors: [], revisions: [] });
    const role: M2Row = { ...provenance(), kind: 'commission_participant', data: {
      body: proposeCanonicalId(bodyKey), name, roleAsStated: 'Witness',
      identity: { authorityKey: commissionPersonAuthorityKey(bodyKey, name), canonicalId: null },
    } };
    const f = fixture([commission(), role]);
    const claimSha256 = m2ClaimHash(role);
    const personIdentity = { kind: 'new_person' as const, reviewedOn: today, reviewedBy: 'founder' as const,
      claimSha256, sourceClaimSha256: sha256('preliminary claim'), canonicalSnapshotSha256: sha256(stableJson(census())),
      identity: role.data.identity };
    const receipt = { claimSha256, reviewedOn: today, personIdentity };
    const decisionSha256 = sha256(stableJson(receipt));
    f.evidence.founderDecisions[1] = { ...receipt, decisionSha256 };
    f.rows[1].founderReview = { reviewedOn: today, decisionSha256 };
    const p = request(f.rows, f.evidence);
    const offline = validateM2Publication({ packageSha256: p.manifest.packageSha256, payload: JSON.parse(p.package_json) },
      { expectedPackageSha256: p.manifest.packageSha256, evidence: f.evidence, checkedAt: new Date().toISOString() });
    expect(offline.rows[1]).toMatchObject({ codes: ['CANONICAL_NAME_CANDIDATE'] });
    approve(p);
    refused(p, 'CANONICAL_NAME_CANDIDATE');
  });

  it('restricts approvals and writes to their intended roles', () => {
    expect(run("set role anon; select public.publish_entity_publication('{}')").error).toContain('permission denied');
    expect(run("set role authenticated; select public.get_publication_receipt(repeat('a',64))").error).toContain('permission denied');
    expect(run('set role service_role; select * from public.entity_m2_publication_approvals').error).toContain('permission denied');
    expect(run("set role service_role; insert into public.entity_m2_publication_revocations values ('package',repeat('a',64))").error)
      .toContain('permission denied');
    expect(run('set role service_role; delete from public.entity_m2_fact_versions').error).toContain('permission denied');
    const forged = run(`set role service_role; insert into public.entity_publication_receipts
      (id,request_sha256,manifest,entities_inserted,bindings_inserted,bindings_reused,connections_inserted,m2_result)
      values (repeat('a',64),repeat('b',64),'{"version":"entity-publication-m2-v1"}',0,0,0,0,'{}')`);
    expect(forged.error).toContain('M2_RECEIPT_WRITE_FORBIDDEN');
    expect(run('set role service_role; select count(*) from public.entity_m2_fact_heads').output).toBe('0');
  });

  for (const replay of replays) {
    it.skipIf(!replay.dir)(`publishes the passing ${replay.label} subset and excludes every refused claim`, () => {
      const dir = replay.dir!;
      const packageBytes = readFileSync(join(dir, 'replay/admission-package.json'), 'utf8');
      const evidenceBytes = readFileSync(join(dir, 'replay/trusted-evidence.json'), 'utf8');
      const founderBytes = readFileSync(join(dir, 'replay', replay.founderFile), 'utf8');
      if (replay.label === 'founder closeout') {
        expect(sha256(founderBytes)).toBe('f93f774f367c856ae9a45095db33a9deefe16afc0bbc3e9cda1567ee943d2071');
      } else {
        const founder = JSON.parse(founderBytes);
        expect(founder.rosterReuses).toHaveLength(9);
        expect(founder.personDecisions).toHaveLength(23);
      }
      const parent = JSON.parse(packageBytes);
      expect(parent.packageSha256).toBe(replay.packageSha256);
      const evidence = m2ValidationEvidence.parse(JSON.parse(evidenceBytes));
      const hash = parent.packageSha256;
      const checkedAt = new Date().toISOString();
      const validation = validateM2Publication(parent, { expectedPackageSha256: hash, checkedAt, evidence });
      if (validation.code) throw new Error(validation.code);
      expect(validation).toMatchObject({ passed: replay.passed, refused: replay.refused });
      expect(validation.byCode.CANONICAL_NAME_CANDIDATE).toBe(replay.nameHolds);
      expect(validation.byCode.ROSTER_LINK_REFUSED).toBe(replay.cabinetHolds);
      const payload = m2PayloadSchema.parse(parent.payload);
      const canonical = evidence.canonical!;
      seedCensus(canonical);
      expect(census()).toEqual(canonical);
      const capture = evidence.captures.find(c => c.url === PARLIAMENT_MEMBERS_URL && c.capturedAt.startsWith('2026-12-08'))!;
      const raw = readFileSync('/home/lunga/openpulse-acquisition/m2-directories-20261208/parliament.html', 'utf8');
      expect(sha256(raw)).toBe(capture.captureSha256);
      register(raw, capture.capturedAt);
      const rows = validation.rows.filter(row => row.verdict === 'pass').map(row => payload.rows[row.index - 1]);
      const matter = rows.find(row => row.kind === 'matter_candidate')!;
      expect(matter.kind === 'matter_candidate' && matter.data.reviewReference).toBe('MM1');
      const pdfHash = matter.source.captureSha256!;
      const pdf = readFileSync(join('/home/lunga/openpulse-acquisition/madlanga-tor-20261208', pdfHash + '.bin'));
      expect(createHash('sha256').update(pdf).digest('hex')).toBe(pdfHash);
      const extracted = spawnSync('/usr/bin/pdftotext', ['-layout', '-', '-'], { input: pdf, encoding: 'utf8', maxBuffer: 2_000_000 });
      expect(extracted.status).toBe(0);
      const text = extracted.stdout;
      expect(/appoint a Judicial Commission of Inquiry/iu.test(text.replace(/\s+/gu, ' '))).toBe(true);
      db(`insert into public.knowledge_chunks(id,title,content) values ('${sourceId}','Proclamation R.269 of 2025',${literal(text)})`);
      const p = request(rows, evidence, hash, { [m2ClaimHash(matter)]: { captureSha256: pdfHash, source_identity: 'knowledge_chunks',
        source_record_id: sourceId, source_sha256: sha256(text), participants: [] } });
      const check = validateM2Publication({ packageSha256: p.manifest.packageSha256, payload: JSON.parse(p.package_json) },
        { expectedPackageSha256: p.manifest.packageSha256, checkedAt, evidence });
      expect(check).toMatchObject({ verdict: 'pass', passed: rows.length, refused: 0 });
      approve(p);
      const receipt = apply(p);
      const included = new Set(rows.map(m2ClaimHash));
      const excluded = validation.rows.filter(r => !included.has(r.claimSha256));
      expect(db(`select count(*) from public.entity_m2_fact_versions
        where version_sha256 in (select jsonb_array_elements_text(${jsonLiteral(excluded.map(r => r.claimSha256))}))`)).toBe('0');
      expect(state()).toMatchObject({ versions: rows.length, heads: rows.length, receipts: 1 });

      const people = JSON.parse(db(`select jsonb_build_object(
        'inserted', count(distinct f.canonical_id) filter (where c.id is null),
        'reused', count(distinct f.canonical_id) filter (where c.id is not null))
        from public.entity_m2_fact_versions f join public.entities e on e.id = f.canonical_id and e.type = 'person'
        left join jsonb_to_recordset(${jsonLiteral(canonical.entities)}) c(id uuid) on c.id = e.id
        where f.kind in ('roster_link', 'cabinet_entry', 'commission_office_holder', 'commission_participant')`));
      const reviewed = evidence.identityReuse!;
      const owners = new Map(census().entities.map(entity => [entity.id, entity]));
      const before = new Map(canonical.entities.map(entity => [entity.id, entity]));
      const variantAuthorityKeys = new Set<string>();
      for (const decision of reviewed) {
        const row = rows.find(candidate => m2ClaimHash(candidate) === decision.claimSha256);
        if (row?.kind !== 'roster_link') throw new Error('M2_REVIEWED_ROSTER_REUSE_NOT_APPLIED');
        const owner = owners.get(decision.entityId)!;
        expect(owner.name).toBe(before.get(decision.entityId)?.name);
        if (normalizeEntityName(owner.name) !== normalizeEntityName(row.data.officialName)) {
          expect(owner.aliases).toContain(row.data.officialName);
          variantAuthorityKeys.add(decision.authorityKey);
        }
      }
      expect(reviewed).toHaveLength(replay.reusedRoster);
      expect(variantAuthorityKeys.size).toBe(replay.variants);
      const variantCabinet = payload.rows.filter(row => row.kind === 'cabinet_entry' && row.data.parliamentKey
        && variantAuthorityKeys.has(row.data.parliamentKey));
      expect(variantCabinet).toHaveLength(replay.variantCabinet);
      expect(variantCabinet.every(row => included.has(m2ClaimHash(row)))).toBe(true);
      expect(people).toEqual({ inserted: replay.insertedPeople, reused: replay.reusedPeople });
      expect(Number(db("select count(*) from public.entity_m2_fact_versions where kind in ('commission_office_holder','commission_participant')")))
        .toBe(replay.commissionRoles);
      const summary = { parentSha256: hash, subsetSha256: p.manifest.packageSha256, evidenceSha256: p.manifest.evidenceSha256,
        byKind: validation.byKind, published: receipt.result, people, rosterReuses: reviewed.length,
        variantReuses: variantAuthorityKeys.size, variantCabinetEntries: variantCabinet.length,
        excluded: validation.refused, excludedPersisted: 0 };
      const evidenceDir = process.env.M2_PUBLICATION_EVIDENCE_DIR;
      if (evidenceDir) writeFileSync(join(evidenceDir, replay.summaryFile), JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
      const policeCaptureDir = process.env.M2_POLICE_CAPTURE_DIR;
      const policeOutputDir = process.env.M2_POLICE_OUTPUT_DIR;
      if (replay.label === 'founder bind' && policeCaptureDir && policeOutputDir) {
        replayPoliceFacts(p, payload, evidence, policeCaptureDir, policeOutputDir);
      }
    });
  }
});
