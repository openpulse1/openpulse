import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { normalizeMatterReference } from '@/lib/entities/matters';

// Runs only in a throwaway Postgres container with no network. It never connects to Azure.
// ENTITY_MATTERS_DB_TEST=isolated-local npx vitest run __tests__/entity-matters-db.test.ts
const DOCKER = '/usr/bin/docker';
const enabled = process.env.ENTITY_MATTERS_DB_TEST === 'isolated-local';
const container = `openpulse-entity-matters-${randomBytes(4).toString('hex')}`;
const migration = readFileSync(join(__dirname, '../supabase/migrations/20261105090000_entity_matters.sql'), 'utf8');
const sha = (c: string) => c.repeat(64);

const psql = (sql: string, role?: string) => execFileSync(DOCKER, ['exec', '-i', container, 'psql', '-X', '-qAt',
  '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'],
{ input: (role ? `set role ${role};\n` : '') + sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();

const failure = (sql: string, role?: string): string => {
  try { psql(sql, role); } catch (error) { return String((error as { stderr?: string }).stderr ?? error); }
  return 'NO_ERROR';
};

const lit = (value: unknown) => `'${JSON.stringify(value).replace(/'/g, "''")}'::jsonb`;
const anchor = (issuing_authority: string, reference: string, record_type = 'tender', jurisdiction = 'national') => ({
  issuing_authority, jurisdiction, record_type, reference,
  source_identity: 'fixture', source_record_id: `rec-${reference}`, source_sha256: sha('a'),
});
const store = (p: unknown, role = 'service_role') => psql(`select public.store_matter(${lit(p)});`, role);

describe.skipIf(!enabled)('entity matters migration (isolated local Postgres)', { timeout: 120_000 }, () => {
  beforeAll(() => {
    execFileSync(DOCKER, ['run', '-d', '--rm', '--network', 'none', '--name', container,
      '--label', 'openpulse.entity-matters-test=true', '--tmpfs', '/var/lib/postgresql/data',
      '-e', 'POSTGRES_PASSWORD=local-only', 'postgres:17-alpine', '-c', 'fsync=off', '-c', 'synchronous_commit=off'],
    { stdio: 'ignore' });
    for (let i = 0; i < 240; i++) {
      try { execFileSync(DOCKER, ['exec', container, 'pg_isready', '-U', 'postgres', '-q'], { stdio: 'ignore' }); psql('select 1'); break; }
      catch { execFileSync('/usr/bin/sleep', ['1']); }
    }
    // Minimal production shapes the migration depends on (initial schema and role names).
    psql(`
      create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
      grant usage on schema public to service_role;
      create type public.entity_type as enum ('person', 'party', 'organization');
      create table public.entities (id uuid primary key default gen_random_uuid(), name text not null,
        slug text not null unique, type public.entity_type not null, keywords text[] not null default '{}',
        metadata jsonb default '{}', active boolean not null default true,
        created_at timestamptz not null default now(), updated_at timestamptz not null default now());
      grant select, insert on public.entities to service_role;
      insert into public.entities(id, name, slug, type) values
        ('00000000-0000-4000-8000-000000000001', 'Synthetic Witness', 'synthetic-witness', 'person');`);
    psql(migration);
  }, 300_000);

  afterAll(() => { try { execFileSync(DOCKER, ['rm', '-f', container], { stdio: 'ignore' }); } catch { /* already gone */ } }, 60_000);

  it('refuses a second matter claiming an anchor another matter owns, across reference spellings', () => {
    const first = store({ name: 'Tender RFQ 12/2025', anchors: [anchor('SAPS', 'RFQ 12/2025')] });
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(failure(`select public.store_matter(${lit({ name: 'Other', anchors: [anchor(' saps ', 'rfq-12-2025')] })});`, 'service_role'))
      .toContain('MATTER_ANCHOR_OWNED');
    expect(psql('select count(*) from public.entities where type = \'matter\'')).toBe('1');
  });

  it('keeps the same reference from a different issuing authority, record type or jurisdiction as a separate matter', () => {
    const dpw = store({ name: 'DPW RFQ 12/2025', anchors: [anchor('DPW', 'RFQ 12/2025')] });
    const quote = store({ name: 'SAPS case 12/2025', anchors: [anchor('SAPS', 'RFQ 12/2025', 'case')] });
    const gauteng = store({ name: 'Gauteng SAPS RFQ', anchors: [anchor('SAPS', 'RFQ 12/2025', 'tender', 'gauteng')] });
    expect(new Set([dpw, quote, gauteng]).size).toBe(3);
    expect(psql("select count(distinct entity_id) from public.entity_matter_anchors where normalized_reference = 'RFQ-12-2025'")).toBe('4');
  });

  it('replays an existing matter without inserting anything', () => {
    const id = psql("select entity_id from public.entity_matter_anchors where issuing_authority = 'dpw'");
    const before = psql('select (select count(*) from public.entity_matter_anchors) || \'/\' || (select count(*) from public.entities)');
    expect(store({ matter_id: id, anchors: [anchor('DPW', 'rfq.12.2025')] })).toBe(id);
    expect(psql('select (select count(*) from public.entity_matter_anchors) || \'/\' || (select count(*) from public.entities)')).toBe(before);
  });

  it('round-trips a commission matter with a witness participant and its source span', () => {
    const id = store({
      name: 'Synthetic Commission of Inquiry',
      anchors: [anchor('Presidency', 'Proclamation 1 of 2025', 'commission')],
      participants: [{ entity_id: '00000000-0000-4000-8000-000000000001', role: 'witness', level: 'confirmed',
        source_identity: 'fixture', source_record_id: 'transcript-day-3', source_sha256: sha('b'), span_start: 120, span_end: 168 }],
    });
    expect(psql(`select role || '|' || level || '|' || span_start || '|' || span_end || '|' || source_record_id
      from public.entity_matter_participants where matter_id = '${id}'`)).toBe('witness|confirmed|120|168|transcript-day-3');
    expect(psql(`select normalized_reference from public.entity_matter_anchors where entity_id = '${id}'`)).toBe('PROCLAMATION-1-OF-2025');
  });

  it('rejects invalid participants, roles, hashes and empty anchors', () => {
    const matterId = psql("select entity_id from public.entity_matter_anchors where issuing_authority = 'dpw'");
    const base = { matter_id: matterId, anchors: [anchor('DPW', 'RFQ 12/2025')] };
    const participant = { entity_id: '00000000-0000-4000-8000-000000000001', role: 'witness', level: 'confirmed',
      source_identity: 'fixture', source_record_id: 'r1', source_sha256: sha('c') };
    expect(failure(`select public.store_matter(${lit({ ...base, participants: [{ ...participant, entity_id: matterId }] })});`, 'service_role'))
      .toContain('MATTER_PARTICIPANT_INVALID');
    expect(failure(`select public.store_matter(${lit({ ...base, participants: [{ ...participant, role: 'associate' }] })});`, 'service_role'))
      .toContain('entity_matter_participants_role_check');
    expect(failure(`select public.store_matter(${lit({ name: 'X', anchors: [{ ...anchor('NPA', 'CAS 9/2025'), source_sha256: 'nothex' }] })});`, 'service_role'))
      .toContain('source_sha256_check');
    expect(failure(`select public.store_matter(${lit({ name: 'X', anchors: [] })});`, 'service_role')).toContain('MATTER_ANCHORS_REQUIRED');
    expect(failure(`select public.store_matter(${lit({ name: 'X', anchors: [anchor('NPA', ' / - ')] })});`, 'service_role')).toContain('MATTER_INVALID_ANCHOR');
  });

  it('is append-only for the application role and closed to anon', () => {
    expect(failure("update public.entity_matter_anchors set reference = 'x';", 'service_role')).toContain('permission denied');
    expect(failure('delete from public.entity_matter_participants;', 'service_role')).toContain('permission denied');
    expect(failure(`select public.store_matter(${lit({ name: 'X', anchors: [anchor('NPA', 'CAS 1/2025')] })});`, 'anon')).toContain('permission denied');
  });

  it('normalises references exactly as normalizeMatterReference does', () => {
    const samples = ['rfq 12 / 2025', 'RFQ-12-2025', 'RFQ.12.2025', ' a//b..c ', 'RFQ 012/2025', 'cas\t44\n2025', 'Proclamation 1 of 2025'];
    for (const sample of samples) {
      const quoted = "'" + sample.replace(/'/g, "''") + "'";
      expect(psql(`select public.normalize_matter_reference(${quoted});`), sample).toBe(normalizeMatterReference(sample));
    }
  });
});
