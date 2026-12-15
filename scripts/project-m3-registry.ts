/** After M2 publication: tsx scripts/project-m3-registry.ts plan|apply <receipt SHA-256>.
 * psql uses the operator's connection settings. Never log records or connection details.
 */
import { INSTITUTION_BODIES } from '../lib/entities/connectors/institutions';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { loadPublishedRegistry } from '../azure/scheduler/src/discovery/worker';
import { buildRegistry, type RegistryInput } from '../lib/entities/discovery-v2/registry';
import { proposeCanonicalId } from '../lib/entities/publication-package';
import { institutionHeadAuthorityKey } from '../lib/entities/m2-publication-validator';
import { m2Digest, m2RowSchema, type M2CabinetRow } from '../lib/entities/m2-publication-contract';

const snapshot = z.object({
  revision: m2Digest, publishedAt: z.iso.datetime({ offset: true }),
  facts: z.array(z.object({ id: z.uuid().nullable(), row: m2RowSchema })).max(20_000),
});
type Entry<K extends 'members' | 'cabinet' | 'police'> = RegistryInput[K][number];

function singleDay(days: Set<string>) {
  if (days.size !== 1) throw new Error('M3_MISSING_OR_MIXED_DATES');
  return [...days][0];
}

type Facts = z.infer<typeof snapshot>['facts'];
type Owners = Map<object, string>;

function policeFacts(facts: Facts, owners: Owners) {
  const police: Entry<'police'>[] = [];
  const verified = new Set<string>(), deadlines = new Set<string>();
  for (const { id, row } of facts) {
    if (row.kind !== 'office_fact') continue;
    if (!id) throw new Error('M3_MISSING_CANONICAL');
    const d = row.data;
    if (!/^(acting )?minister of police$/iu.test(d.office) || d.status === 'ended') continue;
    if (d.effectiveDate || d.departureDate) throw new Error('M3_DATED_TERM_UNSUPPORTED');
    const entry = { personName: d.personName, office: d.office, personKey: d.identity.authorityKey,
      status: d.status === 'in_office' ? 'substantive' as const : d.status, effectiveDate: null, departureDate: null };
    police.push(entry);
    owners.set(entry, id);
    verified.add(d.verifiedOn);
    deadlines.add(d.reviewUntil);
  }
  return { police, verified, deadlines };
}

function heldPeople(facts: Facts, verifiedIds: Set<string | undefined>) {
  const excluded = new Set<string>();
  for (const { id, row } of facts) {
    if (row.kind !== 'cabinet_entry') continue;
    if (!id) throw new Error('M3_MISSING_CANONICAL');
    const d = row.data;
    const label = d.founderLabel ?? d;
    // Directory membership cannot establish Police status. Suppress the same
    // person through other keys too, without blacklisting a name or surname.
    if (label.office === 'minister' && label.portfolio?.trim().toLowerCase() === 'police'
      && !verifiedIds.has(id)) excluded.add(id);
  }
  return excluded;
}

function cabinetOffice(row: M2CabinetRow, captures: Set<string>) {
  const d = row.data;
  if (d.hold && !d.founderLabel) return null;
  const { office, portfolio } = d.founderLabel ?? d;
  if (!office || !row.source.capturedAt || d.effectiveDate || d.departureDate) throw new Error('M3_INVALID_DIRECTORY');
  captures.add(new Date(row.source.capturedAt).toISOString().slice(0, 10));
  return { name: d.name, office, portfolio, personKey: d.parliamentKey };
}

function directories(facts: Facts, owners: Owners, excluded: Set<string>) {
  const members: Entry<'members'>[] = [];
  const cabinet: Entry<'cabinet'>[] = [];
  const captures = new Set<string>();
  const departures = new Set(facts.flatMap(({ row }) => row.kind === 'roster_departure' ? [row.data.authorityKey] : []));
  for (const { id, row } of facts) {
    if (row.kind === 'roster_departure') continue;
    if (!id) throw new Error('M3_MISSING_CANONICAL');
    if (excluded.has(id)) continue;
    if (row.kind === 'roster_link') {
      const { identity, officialName, rosterName, party } = row.data;
      if (!identity.authorityKey) throw new Error('M3_MISSING_ROSTER_KEY');
      if (departures.has(identity.authorityKey)) continue;
      const member = { authorityKey: identity.authorityKey, officialName, rosterName, party };
      members.push(member);
      owners.set(member, id);
    } else if (row.kind === 'cabinet_entry') {
      const entry = cabinetOffice(row, captures);
      if (!entry) continue;
      cabinet.push(entry);
      owners.set(entry, id);
    }
  }
  return { members, cabinet, captures };
}

export function projectRegistry(value: unknown) {
  const { revision, publishedAt, facts } = snapshot.parse(value);
  const owners: Owners = new Map();
  const { police, verified, deadlines } = policeFacts(facts, owners);
  const excluded = heldPeople(facts, new Set(police.map(entry => owners.get(entry))));
  const { members, cabinet, captures } = directories(facts, owners, excluded);
  const heads = facts.flatMap(({ id, row }) => {
    if (row.kind !== 'institution_head') return [];
    const { bodyKey, identity, ...term } = row.data;
    const body = INSTITUTION_BODIES.find(b => b.id === bodyKey);
    const key = institutionHeadAuthorityKey(bodyKey, term.personName);
    const expected = identity.canonicalId ?? (identity.authorityKey === key ? proposeCanonicalId(key) : null);
    if (!body || body.headTitle !== term.headTitle || !id || expected !== id) {
      throw new Error('M3_INVALID_HEAD');
    }
    const entry = { ...term, body: bodyKey, bodyName: body.officialName };
    owners.set(entry, id);
    return [entry];
  });
  const input: RegistryInput = { members, cabinet, police, heads, policeVerifiedOn: singleDay(verified),
    cabinetCapturedOn: singleDay(captures), headsVerifiedOn: publishedAt.slice(0, 10) };
  const canonicalIds: Record<string, string> = {};
  buildRegistry(input, (entry, key) => {
    const id = owners.get(entry);
    if (!id || (canonicalIds[key] && canonicalIds[key] !== id)) throw new Error('M3_CANONICAL_COLLISION');
    canonicalIds[key] = id;
  });
  const projection = { revision, input, canonicalIds, policeReviewUntil: singleDay(deadlines) };
  loadPublishedRegistry(projection);
  return { ...projection, publishedAt };
}

type Sql = (sql: string) => string;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

export function writeRegistry(sql: Sql, receipt: string, apply: boolean) {
  const revision = m2Digest.parse(receipt);
  const begin = "begin isolation level read committed; set local role service_role; set local timezone='UTC';";
  const source = "entity_publication_internal.m3_projection_source('" + revision + "')";
  const raw = sql(begin + 'select ' + source + '::text; commit;');
  const projection = projectRegistry(JSON.parse(raw));
  if (projection.revision !== revision) throw new Error('M3_STALE_RECEIPT');
  const summary = { revision, keys: Object.keys(projection.canonicalIds).length };
  if (!apply) return { ...summary, result: 'plan' };
  // Base64 keeps arbitrary labels and psql meta-commands out of SQL syntax.
  const encoded = Buffer.from(JSON.stringify(projection)).toString('base64');
  const result = sql(begin + `
    do $guard$
    begin
      if encode(sha256(convert_to(${source}::text,'UTF8')),'hex') is distinct from '${digest(raw)}'
        then raise exception 'M3_SOURCE_CHANGED'; end if;
    end $guard$;
    with data as (select convert_from(decode('${encoded}','base64'),'UTF8')::jsonb as p),
    inserted as (
      insert into public.entity_discovery_v2_registry(revision,published_at,police_review_until,input,canonical_ids)
      select p->>'revision',(p->>'publishedAt')::timestamptz,(p->>'policeReviewUntil')::date,p->'input',p->'canonicalIds'
      from data on conflict (revision) do nothing returning revision
    )
    select case when exists(select from inserted) then 'inserted'
      when exists(select from public.entity_discovery_v2_registry r,data where revision=p->>'revision'
        and published_at=(p->>'publishedAt')::timestamptz and police_review_until=(p->>'policeReviewUntil')::date
        and input=p->'input' and canonical_ids=p->'canonicalIds') then 'unchanged' else 'conflict' end;
    commit;`);
  if (result !== 'inserted' && result !== 'unchanged') throw new Error('M3_REGISTRY_CONFLICT');
  return { ...summary, result };
}

function psql(input: string) {
  const r = spawnSync('/usr/bin/psql', ['-XqAtw', '-v', 'ON_ERROR_STOP=1'], { input, encoding: 'utf8', maxBuffer: 32 << 20 });
  if (r.status !== 0) throw new Error('M3_DATABASE_ERROR');
  return r.stdout.trim();
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [mode, receipt, ...extra] = process.argv.slice(2);
  if (!['plan', 'apply'].includes(mode) || !receipt || extra.length) throw new Error('M3_USAGE');
  try {
    console.log(JSON.stringify(writeRegistry(psql, receipt, mode === 'apply')));
  } catch (error) {
    console.error(error instanceof Error && /^M3_[A-Z_]+$/u.test(error.message) ? error.message : 'M3_PROJECTION_INVALID');
    process.exitCode = 1;
  }
}
