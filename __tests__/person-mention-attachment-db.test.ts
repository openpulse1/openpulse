import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ATTACHMENT_ABBREVIATIONS, ATTACHMENT_ANCHOR_GAP, ATTACHMENT_CLAUSE_CUES, ATTACHMENT_DOCUMENT_CUES, ATTACHMENT_NEAR_CUES,
  ATTACHMENT_NEAR_TOKENS, ATTACHMENT_PRE_NAME_CUES,
  personMentionAttachment } from '@/lib/entities/discovery';
import { ATTACHMENT_CASES } from './fixtures/person-mention-attachment-cases';

// Runs only in a throwaway Postgres container with no network. It never connects to Azure.
// PERSON_ATTACHMENT_DB_TEST=isolated-local npx vitest run __tests__/person-mention-attachment-db.test.ts
const DOCKER = '/usr/bin/docker';
const enabled = process.env.PERSON_ATTACHMENT_DB_TEST === 'isolated-local';
const container = `openpulse-person-attachment-${randomBytes(4).toString('hex')}`;
const read = (name: string) => readFileSync(join(__dirname, '../supabase/migrations', name), 'utf8');
const psql = (sql: string) => execFileSync(DOCKER, ['exec', '-i', container, 'psql', '-X', '-qAt',
  '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'], { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const lit = (value: unknown) => `'${JSON.stringify(value).replace(/'/g, "''")}'::jsonb`;

function generatedCases() {
  const name = 'Jane Civic';
  const before = ['not a b c d RiverWatch ', 'not a b c RiverWatch ', 'RiverWatch said nor ', '', 'RiverWatch organiser ', 'A teacher named ', 'The other ', 'Unlike RiverWatch, ', 'Ms. ', 'J. ',
    'RiverWatch met. ', 'RiverWatch met.\n\n', 'RiverWatch; ', 'Mr.RiverWatch ', 'Dr. RiverWatch chair ', 'RIVERWATCH… '];
  const after = ['', ' spoke.', ' of RiverWatch spoke.', ' is not the RiverWatch organiser.', ' isn’t with RiverWatch.',
    ' discussed RiverWatch. Her namesake bakes.', ' spoke. RiverWatch agreed.', ' rather than RiverWatch spoke.',
    ', no relation, joined RiverWatch.', ' (RiverWatch) said | other', ' told St. RiverWatch members.', ' joined River Watch.'];
  const cases: Array<{ text: string; start: number; end: number; anchors: string[] }> = [];
  for (const prefix of before) for (const suffix of after) {
    const text = prefix + name + suffix, start = Array.from(prefix).length;
    cases.push({ text, start, end: start + Array.from(name).length, anchors: ['RiverWatch'] });
    cases.push({ text, start, end: start + Array.from(name).length, anchors: ['River Watch', ''] });
  }
  for (const item of ATTACHMENT_CASES) {
    const start = Array.from(item.text.slice(0, item.text.indexOf(item.name))).length;
    cases.push({ text: item.text, start, end: start + Array.from(item.name).length, anchors: item.anchors });
  }
  return cases;
}

describe.skipIf(!enabled)('person mention attachment parity (isolated local Postgres)', { timeout: 120_000 }, () => {
  beforeAll(() => {
    execFileSync(DOCKER, ['run', '-d', '--rm', '--network', 'none', '--name', container,
      '--label', 'openpulse.person-attachment-test=true', '--tmpfs', '/var/lib/postgresql/data',
      '-e', 'POSTGRES_PASSWORD=local-only', 'postgres:17-alpine', '-c', 'fsync=off', '-c', 'synchronous_commit=off'],
    { stdio: 'ignore' });
    for (let i = 0; i < 240; i++) {
      try { execFileSync(DOCKER, ['exec', container, 'pg_isready', '-U', 'postgres', '-q'], { stdio: 'ignore' }); psql('select 1'); break; }
      catch { execFileSync('/usr/bin/sleep', ['1']); }
    }
    const base = read('20261013120000_entity_connections.sql');
    const nameFunction = base.slice(base.indexOf('create function public.entity_connection_name'), base.indexOf('$$;', base.indexOf('create function public.entity_connection_name')) + 3);
    psql(`create role anon nologin; create role authenticated nologin; create role service_role nologin;\n${nameFunction}\n`);
    psql(read('20261107120000_entity_identity_allocation.sql'));
    psql(read('20261107150000_entity_identity_cue_scope.sql'));
  });
  afterAll(() => { try { execFileSync(DOCKER, ['rm', '-f', container], { stdio: 'ignore' }); } catch { /* already removed */ } });

  it('publishes the same lexicon as the TypeScript rule', () => {
    expect(JSON.parse(psql('select public.person_mention_attachment_lexicon()'))).toEqual({
      abbreviations: ATTACHMENT_ABBREVIATIONS, clause: ATTACHMENT_CLAUSE_CUES, near: ATTACHMENT_NEAR_CUES,
      nearTokens: ATTACHMENT_NEAR_TOKENS, anchorGap: ATTACHMENT_ANCHOR_GAP,
      preName: ATTACHMENT_PRE_NAME_CUES, document: ATTACHMENT_DOCUMENT_CUES });
  });
  it('returns the same decision as TypeScript for every shared and generated case', () => {
    const cases = generatedCases();
    const sql = `select jsonb_agg(public.person_mention_attachment(c->>'text',(c->>'start')::int,(c->>'end')::int,
      array(select jsonb_array_elements_text(c->'anchors'))) order by n) from jsonb_array_elements(${lit(cases)}) with ordinality t(c,n)`;
    const database = JSON.parse(psql(sql)) as Array<string | null>;
    const typescript = cases.map(item => personMentionAttachment(item.text, item.start, item.end, item.anchors));
    const disagreements = cases.map((item, index) => ({ text: item.text, database: database[index], typescript: typescript[index] }))
      .filter(item => item.database !== item.typescript);
    expect(disagreements).toEqual([]);
    expect(cases.length).toBeGreaterThan(300);
    expect(new Set(typescript)).toEqual(new Set([null, 'person_context_conflict', 'person_context_not_attached']));
  });
  it('rejects invalid spans the same way', () => {
    for (const [start, end] of [[-1, 3], [3, 3], [0, 999]]) {
      expect(psql(`select coalesce(public.person_mention_attachment('Jane Civic of RiverWatch',${start},${end},array['RiverWatch']),'null')`))
        .toBe(personMentionAttachment('Jane Civic of RiverWatch', start, end, ['RiverWatch']) ?? 'null');
    }
  });
  it('routes the person evidence validator through the attachment rule', () => {
    const body = psql("select prosrc from pg_proc where proname='validate_person_evidence_connection'");
    expect(body).toContain('public.person_mention_attachment(o->>\'text\',first_char,last_char');
    expect(body).not.toContain("in ' '||public.entity_connection_name(o->>'text')||' '");
  });
});
