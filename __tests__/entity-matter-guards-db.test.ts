import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Runs only in a throwaway Postgres container with no network. It never connects to Azure.
// ENTITY_MATTER_GUARDS_DB_TEST=isolated-local npx vitest run __tests__/entity-matter-guards-db.test.ts
// Link and source tables are reduced to the columns the migrations read.
const DOCKER = '/usr/bin/docker';
const enabled = process.env.ENTITY_MATTER_GUARDS_DB_TEST === 'isolated-local';
const container = `openpulse-entity-matter-guards-${randomBytes(4).toString('hex')}`;
const read = (name: string) => readFileSync(join(__dirname, '../supabase/migrations', name), 'utf8');
const hex = (c: string) => c.repeat(64);
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const PERSON = '00000000-0000-4000-8000-000000000001';
const ARTICLE = '10000000-0000-4000-8000-000000000001';
const CHUNK = '20000000-0000-4000-8000-000000000001';
const CHUNK2 = '20000000-0000-4000-8000-000000000002';
const PMG = '30000000-0000-4000-8000-000000000001';
const TITLE = 'Commission hears evidence';
const CONTENT = 'Ms Adèle Witness testified before the commission on Tuesday about procurement.';
const ARTICLE_TEXT = `${TITLE}\n\n${CONTENT}`;
const CHUNK_TEXT = 'Proclamation No. 1 of 2025 establishes the commission.';
const CHUNK2_TEXT = 'Tender RFQ 12/2025 and tender RFQ 13/2025 were awarded by the department.';
const PMG_TEXT = 'Question 101\n\nThe Minister replied to the question.';

const psqlArgs = ['exec', '-i', container, 'psql', '-X', '-qAt', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'];
const psql = (sql: string, role?: string) => execFileSync(DOCKER, psqlArgs,
  { input: (role ? `set role ${role};\n` : '') + sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const failure = (sql: string, role?: string): string => {
  try { psql(sql, role); } catch (error) { return String((error as { stderr?: string }).stderr ?? error); }
  return 'NO_ERROR';
};
const lit = (value: unknown) => `'${JSON.stringify(value).replace(/'/g, "''")}'::jsonb`;
const q = (value: string) => `'${value.replace(/'/g, "''")}'`;
const counts = () => psql(`select (select count(*) from public.entities) || '/' || (select count(*) from public.entity_matter_anchors)
  || '/' || (select count(*) from public.entity_matter_participants) || '/' || (select count(*) from public.entity_dependencies)`);

const anchor = (over: Record<string, unknown> = {}) => ({ issuing_authority: 'Presidency', jurisdiction: 'national',
  record_type: 'commission', reference: 'Proclamation 1 of 2025', source_identity: 'knowledge_chunks',
  source_record_id: CHUNK, source_sha256: sha256(CHUNK_TEXT), ...over });
const tender = (reference: string, over: Record<string, unknown> = {}) => anchor({ issuing_authority: 'DPW',
  record_type: 'tender', reference, source_record_id: CHUNK2, source_sha256: sha256(CHUNK2_TEXT), ...over });
const witness = (over: Record<string, unknown> = {}) => ({ entity_id: PERSON, role: 'witness', level: 'confirmed',
  source_identity: 'articles', source_record_id: ARTICLE, source_sha256: sha256(ARTICLE_TEXT),
  span_start: TITLE.length + 5, span_end: TITLE.length + 17, ...over });
const store = (p: unknown) => psql(`select public.store_matter(${lit(p)});`, 'service_role');

// Direct inserts that bypass store_matter, as any service_role writer could.
const insertParticipant = (row: Record<string, unknown>) => `insert into public.entity_matter_participants(matter_id, entity_id,
  role, level, source_identity, source_record_id, source_sha256, span_start, span_end) select matter_id, entity_id, role, level,
  source_identity, source_record_id, source_sha256, span_start, span_end
  from jsonb_populate_record(null::public.entity_matter_participants, ${lit(row)});`;
const insertAnchor = (row: Record<string, unknown>) => `insert into public.entity_matter_anchors(entity_id, issuing_authority,
  jurisdiction, record_type, reference, normalized_reference, source_identity, source_record_id, source_sha256)
  select entity_id, issuing_authority, jurisdiction, record_type, reference, normalized_reference, source_identity,
  source_record_id, source_sha256 from jsonb_populate_record(null::public.entity_matter_anchors, ${lit(row)});`;

let matter = '';
let legacy = '';

describe.skipIf(!enabled)('entity matter guards (isolated local Postgres)', { timeout: 120_000 }, () => {
  beforeAll(() => {
    execFileSync(DOCKER, ['run', '-d', '--rm', '--network', 'none', '--name', container,
      '--label', 'openpulse.entity-matter-guards-test=true', '--tmpfs', '/var/lib/postgresql/data',
      '-e', 'POSTGRES_PASSWORD=local-only', 'postgres:17-alpine', '-c', 'fsync=off', '-c', 'synchronous_commit=off'],
    { stdio: 'ignore' });
    for (let i = 0; i < 240; i++) {
      try { execFileSync(DOCKER, ['exec', container, 'pg_isready', '-U', 'postgres', '-q'], { stdio: 'ignore' }); psql('select 1'); break; }
      catch { execFileSync('/usr/bin/sleep', ['1']); }
    }
    psql(`
      create role anon nologin; create role authenticated nologin; create role service_role nologin; -- as on Azure: no BYPASSRLS
      grant usage on schema public to service_role;
      create type public.entity_type as enum ('person', 'party', 'organization');
      create table public.entities (id uuid primary key default gen_random_uuid(), name text not null,
        slug text not null unique, type public.entity_type not null, keywords text[] not null default '{}',
        metadata jsonb default '{}', active boolean not null default true,
        created_at timestamptz not null default now(), updated_at timestamptz not null default now());
      create table public.articles (id uuid primary key, title text not null, content text, platform text);
      create table public.knowledge_chunks (id uuid primary key, title text, content text not null);
      create table public.pmg_content (id uuid primary key, title text, body text);
      create table public.entity_authority_bindings (id text primary key, identity_key text not null unique,
        entity_id uuid not null references public.entities(id), version_id text not null);
      create table public.entity_publication_binding_versions (publication_hash text not null,
        identity_key text not null references public.entity_authority_bindings(identity_key), version_id text not null,
        primary key (publication_hash, identity_key));
      create table public.entity_evidence_connections (id text primary key,
        identity_key text not null references public.entity_authority_bindings(identity_key),
        source_identity text not null, source_record_id text not null);
      grant select, insert on public.entities, public.entity_authority_bindings, public.entity_evidence_connections,
        public.entity_publication_binding_versions to service_role;
      grant select on public.articles, public.knowledge_chunks, public.pmg_content to service_role;
      insert into public.entities(id, name, slug, type) values ('${PERSON}', 'Synthetic Person', 'synthetic-person', 'person');
      insert into public.articles values (${q(ARTICLE)}, ${q(TITLE)}, ${q(CONTENT)}, 'rss');
      insert into public.knowledge_chunks values (${q(CHUNK)}, 'Gazette', ${q(CHUNK_TEXT)}), (${q(CHUNK2)}, 'Tenders', ${q(CHUNK2_TEXT)});
      insert into public.pmg_content values (${q(PMG)}, 'Question 101', 'The Minister replied to the question.');`);
    psql(read('20261105090000_entity_matters.sql'));
    psql(read('20261105100000_entity_dependencies.sql'));
    psql(read('20261106090000_entity_link_fixes.sql'));
    // Before the fix: an anchor-only matter, one of whose anchors names an invented source.
    legacy = store({ name: 'Legacy anchor-only matter', anchors: [tender('RFQ 1/2024'),
      tender('RFQ 2/2024', { source_identity: 'fixture', source_record_id: 'rec-1', source_sha256: hex('a') })] });
    psql(read('20261107110000_entity_matter_guards.sql'));
  }, 300_000);

  afterAll(() => { try { execFileSync(DOCKER, ['rm', '-f', container], { stdio: 'ignore' }); } catch { /* gone */ } }, 60_000);

  it('backfills dependency rows for anchors that existed before the fix', () => {
    const rows = psql(`select dependent_kind || '>' || depends_on_kind || '>' || depends_on_id from public.entity_dependencies
      where (dependent_kind = 'matter_anchor' and dependent_id like '${legacy}:%')
         or (dependent_kind = 'matter' and dependent_id = '${legacy}') order by (dependent_kind || '>' || depends_on_kind || '>' || depends_on_id) collate "C"`).split('\n');
    expect(rows).toEqual([
      `matter>matter_anchor>${legacy}:{dpw,national,tender,RFQ-1-2024}`,
      `matter>matter_anchor>${legacy}:{dpw,national,tender,RFQ-2-2024}`,
      `matter_anchor>source_record>fixture:rec-1`,
      `matter_anchor>source_record>knowledge_chunks:${CHUNK2}`,
    ]);
    expect(psql('select count(*) from public.entity_links_missing_dependencies')).toBe('0');
  });

  it('stores a matter end to end through store_matter and records anchor dependencies with it', () => {
    matter = store({ name: 'Synthetic commission', anchors: [anchor()], participants: [witness()] });
    expect(matter).toMatch(/^[0-9a-f-]{36}$/);
    const key = `${matter}:{presidency,national,commission,PROCLAMATION-1-OF-2025}`;
    expect(psql(`select public.entity_matter_anchor_key('${matter}', 'presidency', 'national', 'commission', 'PROCLAMATION-1-OF-2025')`)).toBe(key);
    // Correcting the gazette chunk finds the anchor, the matter and, through it, the participant.
    expect(psql(`select dependent_kind || ':' || depth from public.entity_dependents('source_record', 'knowledge_chunks:${CHUNK}')
      order by depth`).split('\n')).toEqual(['matter_anchor:1', 'matter:2', 'matter_participant:3']);
    expect(psql('select count(*) from public.entity_links_missing_dependencies')).toBe('0');
  });

  it('replays without inserting anything and keeps another authority\'s identical reference separate', () => {
    const before = counts();
    expect(store({ matter_id: matter, anchors: [anchor({ reference: 'proclamation.1.of.2025' })], participants: [witness()] })).toBe(matter);
    expect(counts()).toBe(before);
    const other = store({ name: 'Provincial commission', anchors: [anchor({ issuing_authority: 'Premier Gauteng' })] });
    expect(other).not.toBe(matter);
    expect(failure(`select public.store_matter(${lit({ name: 'Copy', anchors: [anchor({ reference: 'PROCLAMATION 1 OF 2025' })] })});`,
      'service_role')).toContain('MATTER_ANCHOR_OWNED');
  });

  it('refuses an anchor through store_matter whose source is not held or does not match, and keeps nothing', () => {
    const before = counts();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ source_identity: 'fixture' }, 'MATTER_ANCHOR_SOURCE_UNSUPPORTED'],
      [{ source_record_id: '20000000-0000-4000-8000-0000000000ff' }, 'MATTER_ANCHOR_SOURCE_MISSING'],
      [{ source_sha256: hex('f') }, 'MATTER_ANCHOR_SOURCE_MISMATCH'],
    ];
    for (const [over, code] of cases) {
      expect(failure(`select public.store_matter(${lit({ name: 'Bad', anchors: [tender('RFQ 99/2025', over)] })});`, 'service_role'), code)
        .toContain(code);
    }
    expect(counts()).toBe(before);
  });

  it('refuses direct participant inserts that break the matter rules, with their codes', () => {
    const before = counts();
    const base = { matter_id: matter, ...witness(), role: 'complainant' };
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ matter_id: PERSON, entity_id: legacy }, 'MATTER_NOT_FOUND'],
      [{ matter_id: '00000000-0000-4000-8000-0000000000ee' }, 'MATTER_NOT_FOUND'],
      [{ entity_id: '00000000-0000-4000-8000-0000000000ee' }, 'MATTER_PARTICIPANT_INVALID'],
      [{ entity_id: legacy }, 'MATTER_PARTICIPANT_INVALID'],
      [{ span_start: null, span_end: null }, 'MATTER_PARTICIPANT_SPAN_REQUIRED'],
      [{ span_start: 0, span_end: Array.from(ARTICLE_TEXT).length + 1 }, 'MATTER_PARTICIPANT_SPAN_INVALID'],
      [{ span_start: 5, span_end: null }, 'MATTER_PARTICIPANT_SPAN_INVALID'],
      [{ source_identity: 'fixture', source_record_id: 'invented' }, 'MATTER_PARTICIPANT_SOURCE_UNSUPPORTED'],
      [{ source_record_id: '10000000-0000-4000-8000-0000000000ff' }, 'MATTER_PARTICIPANT_SOURCE_MISSING'],
      [{ source_sha256: hex('c') }, 'MATTER_PARTICIPANT_SOURCE_MISMATCH'],
    ];
    for (const [over, code] of cases) {
      expect(failure(insertParticipant({ ...base, ...over }), 'service_role'), code).toContain(code);
    }
    expect(counts()).toBe(before);
    // A row that satisfies every rule is still accepted directly, and gets its dependency rows.
    psql(insertParticipant({ ...base, level: 'probable', source_identity: 'pmg_content', source_record_id: PMG,
      source_sha256: sha256(PMG_TEXT), span_start: null, span_end: null }), 'service_role');
    expect(psql(`select count(*) from public.entity_dependencies where dependent_kind = 'matter_participant'
      and dependent_id = public.entity_matter_participant_key('${matter}', '${PERSON}', 'complainant', '${PMG}')`)).toBe('3');
  });

  it('refuses direct anchor inserts that break the matter rules, with their codes', () => {
    const before = counts();
    const base = { entity_id: matter, issuing_authority: 'dpw', jurisdiction: 'national', record_type: 'tender',
      reference: 'RFQ 12/2025', normalized_reference: 'RFQ-12-2025', source_identity: 'knowledge_chunks',
      source_record_id: CHUNK2, source_sha256: sha256(CHUNK2_TEXT) };
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ entity_id: PERSON }, 'MATTER_NOT_FOUND'],
      [{ source_identity: 'fixture', source_record_id: 'invented', source_sha256: hex('a') }, 'MATTER_ANCHOR_SOURCE_UNSUPPORTED'],
      [{ source_record_id: '20000000-0000-4000-8000-0000000000ff' }, 'MATTER_ANCHOR_SOURCE_MISSING'],
      [{ source_record_id: `${CHUNK2}:1200` }, 'MATTER_ANCHOR_SOURCE_MISSING'],
      [{ source_sha256: hex('b') }, 'MATTER_ANCHOR_SOURCE_MISMATCH'],
      [{ reference: 'RFQ 1/2024', normalized_reference: 'RFQ-1-2024' }, 'MATTER_ANCHOR_OWNED'],
    ];
    for (const [over, code] of cases) {
      expect(failure(insertAnchor({ ...base, ...over }), 'service_role'), code).toContain(code);
    }
    expect(counts()).toBe(before);
    psql(insertAnchor(base), 'service_role');
    expect(psql(`select count(*) from public.entity_dependencies where depends_on_kind = 'matter_anchor'
      and depends_on_id = '${matter}:{dpw,national,tender,RFQ-12-2025}'`)).toBe('1');
  });

  it('takes anchor locks in one sorted order, so reversed anchor lists queue instead of deadlocking', async () => {
    // Test-only: slow every anchor insert so, with locks taken in caller order, each call would
    // hold its first anchor's lock while the other holds the second.
    psql(`create function public.test_slow_anchor() returns trigger language plpgsql as $$
      begin perform pg_sleep(1.5); return new; end $$;
      create trigger test_slow_anchor before insert on public.entity_matter_anchors
        for each row execute function public.test_slow_anchor();`);
    const run = promisify(execFile);
    const call = (anchors: unknown[]) => {
      const child = run(DOCKER, psqlArgs, { encoding: 'utf8' });
      child.child.stdin?.end(`set role service_role;\nselect public.store_matter(${lit({ matter_id: matter, anchors })});\n`);
      return child.then((r) => r.stdout.trim(), (e: { stderr?: string }) => `ERROR ${e.stderr ?? String(e)}`);
    };
    const a = tender('RFQ 21/2025');
    const b = tender('RFQ 22/2025');
    const started = Date.now();
    const first = call([a, b]);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const second = call([b, a]);
    const results = await Promise.all([first, second]);
    psql('drop trigger test_slow_anchor on public.entity_matter_anchors; drop function public.test_slow_anchor();');
    expect(results).toEqual([matter, matter]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(3000); // the second call waited for the first
    expect(psql(`select count(*) from public.entity_matter_anchors where entity_id = '${matter}'
      and normalized_reference in ('RFQ-21-2025', 'RFQ-22-2025')`)).toBe('2');
  });

  it('lists an anchor or matter without dependency rows in the gap view', () => {
    expect(psql('select count(*) from public.entity_links_missing_dependencies')).toBe('0');
    // Simulate a writer that skipped the dependency trigger, and a matter entity with no anchor.
    psql(`alter table public.entity_matter_anchors disable trigger entity_matter_anchors_dependencies;
      ${insertAnchor({ entity_id: matter, issuing_authority: 'dpw', jurisdiction: 'national', record_type: 'tender',
        reference: 'RFQ 13/2025', normalized_reference: 'RFQ-13-2025', source_identity: 'knowledge_chunks',
        source_record_id: CHUNK2, source_sha256: sha256(CHUNK2_TEXT) })}
      alter table public.entity_matter_anchors enable trigger entity_matter_anchors_dependencies;
      insert into public.entities(id, name, slug, type) values
        ('40000000-0000-4000-8000-000000000001', 'Bare matter', 'bare-matter', 'matter');`);
    expect(psql(`select link_kind || '|' || link_id from public.entity_links_missing_dependencies
      order by (link_kind || '|' || link_id) collate "C"`).split('\n')).toEqual([
      'matter_anchor|' + `${matter}:{dpw,national,tender,RFQ-13-2025}`,
      'matter|40000000-0000-4000-8000-000000000001',
    ].sort());
    expect(psql(`select count(*) from public.entity_links_missing_dependencies`, 'service_role')).toBe('2');
  });

  it('keeps the new objects closed to anon and the matter tables append-only for service_role', () => {
    expect(failure(`select public.entity_matter_anchor_key('${matter}', 'a', 'b', 'c', 'D');`, 'anon')).toContain('permission denied');
    expect(failure('select count(*) from public.entity_links_missing_dependencies;', 'anon')).toContain('permission denied');
    expect(failure("update public.entity_matter_anchors set reference = 'x';", 'service_role')).toContain('permission denied');
    expect(failure('delete from public.entity_matter_participants;', 'service_role')).toContain('permission denied');
  });
});
