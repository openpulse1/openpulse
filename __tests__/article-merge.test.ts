import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../scripts/merge-articles.ts', import.meta.url));
const fixturePort = process.env.OPENPULSE_ARTICLE_MERGE_TEST_PORT;
const fixturePassword = process.env.OPENPULSE_ARTICLE_MERGE_TEST_PASSWORD;
const fixtureEnabled = Boolean(fixturePort && fixturePassword);
const sourceDatabase = 'article_merge_source';
const targetDatabase = 'article_merge_target';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const url = (db: string) => 'postgresql://postgres:' + encodeURIComponent(fixturePassword ?? '')
  + '@127.0.0.1:' + (fixturePort ?? '1') + '/' + db;

type Counts = {
  sourceRows: number; targetRows: number; insert: number; duplicate: number;
  conflict: number; missingForeignKey: number; invalidKey: number;
};
type Table = 'articles' | 'pmg_content';
type Plan = {
  planHash: string; sourceSha256: string; targetSha256: string;
  tables: Record<Table, Counts & { insertSha256: string }>;
  issues: Array<{ table: Table; keySha256: string; reason: string }>;
};

function cli(args: string[] = [], options: { answer?: string; source?: string; target?: string } = {}) {
  return spawnSync(process.execPath, ['--import', 'tsx', script, ...args], {
    encoding: 'utf8', input: options.answer ?? '', timeout: 20_000,
    env: {
      NODE_ENV: 'test',
      NODE_OPTIONS: process.env.NODE_OPTIONS,
      LOCAL_ARTICLE_MERGE_SOURCE: options.source ?? url(sourceDatabase),
      LOCAL_ARTICLE_MERGE_TARGET: options.target ?? url(targetDatabase),
    },
  });
}

function query(database: string, sql: string) {
  if (!fixtureEnabled) throw new Error('SYNTHETIC_DATABASE_REQUIRED');
  const result = spawnSync('/usr/bin/psql', ['-XqAtw', '--set=ON_ERROR_STOP=1'], {
    encoding: 'utf8', input: sql, timeout: 15_000,
    env: {
      NODE_ENV: 'test', PGHOST: '127.0.0.1', PGPORT: fixturePort,
      PGUSER: 'postgres', PGDATABASE: database, PGPASSWORD: fixturePassword, PGCONNECT_TIMEOUT: '4',
    },
  });
  if (result.status !== 0) throw new Error('SYNTHETIC_DATABASE_QUERY_FAILED');
  return result.stdout.trim();
}

// The fixture has the migrated column, constraint and trigger shapes while keeping all rows synthetic.
const fixtureSchema = `
  CREATE TYPE public.classifier_stage AS ENUM ('unprocessed', 'no_match', 'keyword', 'llm', 'failed');
  CREATE TABLE public.rss_feeds (id uuid PRIMARY KEY, url text NOT NULL UNIQUE);
  CREATE TABLE public.articles (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), url text NOT NULL UNIQUE, url_hash text NOT NULL UNIQUE,
    title text NOT NULL, content text, summary text, author text, published_at timestamptz,
    source_feed_id uuid REFERENCES public.rss_feeds(id) ON DELETE SET NULL,
    source_name text, source_tier integer, entity_mentions jsonb NOT NULL DEFAULT '[]',
    dominant_themes text[] DEFAULT '{}', issue_categories text[] DEFAULT '{}',
    classifier_stage public.classifier_stage NOT NULL DEFAULT 'unprocessed',
    classifier_confidence double precision, model_used text, processing_error text,
    retry_count integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(), last_retry_at timestamptz,
    metadata jsonb DEFAULT '{}', platform text, province_tags text[] DEFAULT '{}',
    municipality_tags text[] DEFAULT '{}',
    CONSTRAINT articles_url_hash_sha256_check CHECK (url_hash ~ '^[0-9a-f]{64}$')
  );
  CREATE FUNCTION public.update_updated_at() RETURNS trigger
    LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END; $$;
  CREATE TRIGGER trigger_articles_updated_at BEFORE UPDATE ON public.articles
    FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();
  CREATE TABLE public.pmg_content (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), pmg_id text NOT NULL,
    content_type text NOT NULL CHECK (content_type IN
      ('committee-meeting', 'hansard', 'bill', 'question_reply', 'committee-question',
       'call-for-comment', 'daily-schedule', 'tabled-committee-report')),
    title text, body text, committee_name text, is_premium_committee boolean DEFAULT false,
    published_at timestamptz, source_url text, source_attribution text,
    ingested_at timestamptz DEFAULT now(),
    fts tsvector GENERATED ALWAYS AS (to_tsvector('simple',
      coalesce(title, '') || ' ' || coalesce(body, '') || ' ' || coalesce(committee_name, ''))) STORED,
    chunk_index integer DEFAULT 0, total_chunks integer DEFAULT 1,
    CONSTRAINT pmg_content_pmg_id_content_type_chunk_key UNIQUE (pmg_id, content_type, chunk_index)
  );
`;

const quoted = (text: string) => "'" + text.replaceAll("'", "''") + "'";
const articleUrl = (key: string) => 'https://fixture.invalid/' + key;
const publishTime = '2026-11-30 08:17:24.123456+00';
const createdTime = '2026-12-01 09:18:25.654321+00';
const updatedTime = '2026-12-01 11:28:35.012345+00';
const confidential = 'Synthetic private passage with an apostrophe: Ada’s and O\'Brien.';

function insertArticle(db: string, key: string, text = confidential, options: {
  id?: string; feed?: string; urlHash?: string;
} = {}) {
  const source = articleUrl(key);
  query(db, `INSERT INTO public.articles
    (id, url, url_hash, title, content, published_at, created_at, updated_at, source_feed_id, metadata)
    VALUES (${quoted(options.id ?? randomUUID())}, ${quoted(source)}, ${quoted(options.urlHash ?? hash(source))},
    'Fixture article', ${quoted(text)}, ${quoted(publishTime)}, ${quoted(createdTime)}, ${quoted(updatedTime)},
    ${options.feed ? quoted(options.feed) : 'NULL'}, '{"exact":9007199254740993}');`);
}

function insertPmg(db: string, key: string, text = confidential, chunk: number | null = 0, id = randomUUID()) {
  query(db, `INSERT INTO public.pmg_content (id, pmg_id, content_type, title, body, chunk_index, published_at, ingested_at)
    VALUES (${quoted(id)}, ${quoted(key)}, 'hansard', 'Fixture meeting', ${quoted(text)}, ${chunk ?? 'NULL'},
    ${quoted(publishTime)}, ${quoted(createdTime)});`);
}

function plan(): Plan {
  const result = cli();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr + result.stdout).not.toContain(confidential);
  return JSON.parse(result.stdout) as Plan;
}

function apply(receipt: Plan, answer = 'yes\n') {
  return cli(['apply', receipt.planHash], { answer });
}

describe('article merge transport guards', () => {
  it.each([
    { source: 'postgresql://person:unprinted-secret@example.invalid/source' },
    { target: 'postgresql://person:unprinted-secret@localhost/target' },
    { target: 'postgresql://person:unprinted-secret@127.1/target' },
    { target: 'postgresql://person:unprinted-secret@127.0.0.1:0/target' },
    { target: 'postgresql://person:unprinted-secret@127.0.0.1/target?host=elsewhere.invalid' },
  ])('refuses nonliteral endpoints and connection overrides before opening a session', endpoints => {
    const result = cli(['apply', '0'.repeat(64)], { ...endpoints, answer: 'yes\n' });
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe('LOCAL_DATABASE_REQUIRED');
    expect(result.stdout + result.stderr).not.toContain('unprinted-secret');
  });
});

describe.skipIf(!fixtureEnabled)('article merge against a disposable PostgreSQL 17 server', () => {
  beforeAll(() => {
    expect(query('postgres', 'SHOW server_version_num;')).toMatch(/^17\d{4}$/);
    for (const db of [sourceDatabase, targetDatabase]) {
      // The rehearsal creates the two fixture databases once. Later runs reuse only these fixtures.
      if (!query('postgres', `SELECT 1 FROM pg_database WHERE datname = ${quoted(db)};`)) {
        query('postgres', `CREATE DATABASE ${db};`);
        query(db, fixtureSchema);
      }
    }
  });

  beforeEach(() => {
    for (const db of [sourceDatabase, targetDatabase]) {
      query(db, 'ALTER TABLE public.pmg_content DROP CONSTRAINT IF EXISTS merge_test_reject;'
        + 'TRUNCATE public.articles, public.pmg_content, public.rss_feeds;');
    }
  });

  it('plans read-only, requires a hash and typed confirmation, and preserves exact values in both tables', () => {
    insertArticle(sourceDatabase, 'fresh');
    insertPmg(sourceDatabase, 'document');
    const receipt = plan();
    expect(receipt.tables.articles).toMatchObject({ sourceRows: 1, targetRows: 0, insert: 1 });
    expect(receipt.tables.pmg_content.insert).toBe(1);
    expect(receipt.planHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(receipt.tables.articles.insertSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(query(targetDatabase, 'SELECT count(*) FROM public.articles')).toBe('0');
    expect(cli(['apply'], { answer: 'yes\n' }).stderr.trim()).toBe('PLAN_HASH_REQUIRED');
    expect(apply(receipt, 'YES\n').stderr.trim()).toBe('CONFIRMATION_REQUIRED');
    const result = apply(receipt);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr + result.stdout).not.toContain(confidential);
    expect(JSON.parse(result.stdout).inserted).toEqual({ articles: 1, pmg_content: 1 });
    expect(query(targetDatabase, 'SELECT published_at, created_at, updated_at, metadata->>\'exact\' FROM public.articles;'))
      .toBe([publishTime, createdTime, updatedTime, '9007199254740993'].join('|'));
    expect(query(targetDatabase, "SELECT published_at, ingested_at, fts @@ plainto_tsquery('simple', 'synthetic') FROM public.pmg_content;"))
      .toBe([publishTime, createdTime, 't'].join('|'));
  });

  it('counts natural-key duplicates and keeps target fields intact', () => {
    for (const db of [sourceDatabase, targetDatabase]) {
      insertArticle(db, 'same');
      insertPmg(db, 'same');
    }
    query(targetDatabase, "UPDATE public.articles SET source_name = 'Keep target';");
    const receipt = plan();
    expect(receipt.tables.articles).toMatchObject({ duplicate: 1, insert: 0, conflict: 0 });
    expect(receipt.tables.pmg_content.duplicate).toBe(1);
    expect(apply(receipt).status).toBe(0);
    expect(query(targetDatabase, 'SELECT source_name FROM public.articles')).toBe('Keep target');
  });

  it('reports changed text and alternate URL key collisions, then skips both', () => {
    insertArticle(sourceDatabase, 'conflict');
    insertArticle(targetDatabase, 'conflict', 'Target article');
    insertArticle(sourceDatabase, 'alternate');
    insertArticle(targetDatabase, 'alternate', confidential, { urlHash: 'a'.repeat(64) });
    insertPmg(sourceDatabase, 'conflict', confidential);
    insertPmg(targetDatabase, 'conflict', 'Target meeting');
    const receipt = plan();
    expect(receipt.tables.articles.conflict).toBe(2);
    expect(receipt.tables.pmg_content.conflict).toBe(1);
    expect(receipt.issues).toHaveLength(3);
    expect(receipt.issues.every(issue => /^[0-9a-f]{64}$/u.test(issue.keySha256))).toBe(true);
    expect(apply(receipt).status).toBe(0);
    expect(query(targetDatabase, "SELECT count(*) FROM public.articles WHERE content = 'Target article';")).toBe('1');
    expect(query(targetDatabase, "SELECT count(*) FROM public.pmg_content WHERE body = 'Target meeting';")).toBe('1');
  });

  it('reports missing target feed references and keeps the row out', () => {
    const feed = randomUUID();
    query(sourceDatabase, `INSERT INTO public.rss_feeds VALUES ('${feed}', 'https://fixture.invalid/feed');`);
    insertArticle(sourceDatabase, 'foreign', confidential, { feed });
    const receipt = plan();
    expect(receipt.tables.articles).toMatchObject({ missingForeignKey: 1, insert: 0 });
    expect(receipt.issues).toContainEqual(expect.objectContaining({ table: 'articles', reason: 'MISSING_TARGET_FEED' }));
    expect(apply(receipt).status).toBe(0);
    expect(query(targetDatabase, 'SELECT count(*) FROM public.rss_feeds')).toBe('0');
  });

  it('copies a valid feed reference and refuses a reused ID with a different feed URL', () => {
    const agreed = randomUUID();
    const disagreed = randomUUID();
    for (const db of [sourceDatabase, targetDatabase]) {
      query(db, `INSERT INTO public.rss_feeds VALUES
        ('${agreed}', 'https://fixture.invalid/same'), ('${disagreed}', 'https://fixture.invalid/${db}');`);
    }
    insertArticle(sourceDatabase, 'ok-feed', confidential, { feed: agreed });
    insertArticle(sourceDatabase, 'wrong-feed', confidential, { feed: disagreed });
    const receipt = plan();
    expect(receipt.tables.articles).toMatchObject({ missingForeignKey: 1, insert: 1 });
    expect(receipt.issues).toContainEqual(expect.objectContaining({ reason: 'FEED_IDENTITY_CONFLICT' }));
    expect(apply(receipt).status).toBe(0);
    expect(query(targetDatabase, 'SELECT source_feed_id FROM public.articles;')).toBe(agreed);
  });

  it('treats PMG chunk positions as keys and skips a NULL chunk position', () => {
    insertPmg(sourceDatabase, 'multi', confidential, 0);
    insertPmg(sourceDatabase, 'multi', confidential, 1);
    insertPmg(sourceDatabase, 'missing-chunk', confidential, null);
    insertPmg(targetDatabase, 'multi', confidential, 0);
    const receipt = plan();
    expect(receipt.tables.pmg_content).toMatchObject({ duplicate: 1, insert: 1, invalidKey: 1 });
    expect(apply(receipt).status).toBe(0);
    expect(query(targetDatabase, 'SELECT chunk_index FROM public.pmg_content ORDER BY chunk_index;')).toBe('0\n1');
  });

  it('generates target IDs when source IDs already belong to other rows', () => {
    const id = randomUUID();
    insertArticle(sourceDatabase, 'source-id', confidential, { id });
    insertArticle(targetDatabase, 'target-id', 'Retained article', { id });
    insertPmg(sourceDatabase, 'source-id', confidential, 0, id);
    insertPmg(targetDatabase, 'target-id', 'Retained meeting', 0, id);
    const result = apply(plan());
    expect(result.status, result.stderr).toBe(0);
    expect(query(targetDatabase, `SELECT url FROM public.articles WHERE id = '${id}';`)).toBe(articleUrl('target-id'));
    expect(query(targetDatabase, `SELECT pmg_id FROM public.pmg_content WHERE id = '${id}';`)).toBe('target-id');
    expect(query(targetDatabase, 'SELECT count(*) FROM public.articles;')).toBe('2');
    expect(query(targetDatabase, 'SELECT count(*) FROM public.pmg_content;')).toBe('2');
  });

  it.each([sourceDatabase, targetDatabase])('refuses a stale plan after a change in %s', database => {
    insertArticle(sourceDatabase, 'before-plan');
    const receipt = plan();
    insertPmg(database, 'after-plan');
    const result = apply(receipt);
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe('PLAN_CHANGED');
    expect(query(targetDatabase, 'SELECT count(*) FROM public.articles')).toBe('0');
  });

  it('rolls the first table back when the second insert fails', () => {
    insertArticle(sourceDatabase, 'first');
    insertPmg(sourceDatabase, 'second');
    query(targetDatabase, "ALTER TABLE public.pmg_content ADD CONSTRAINT merge_test_reject CHECK (pmg_id <> 'second');");
    const receipt = plan();
    expect(receipt.tables.articles.insert).toBe(1);
    expect(receipt.tables.pmg_content.insert).toBe(1);
    const result = apply(receipt);
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe('DATABASE_ERROR');
    expect(query(targetDatabase, 'SELECT count(*) FROM public.articles')).toBe('0');
    expect(query(targetDatabase, 'SELECT count(*) FROM public.pmg_content')).toBe('0');
  });

  it('plans and inserts zero rows after a successful merge', () => {
    insertArticle(sourceDatabase, 'again');
    insertPmg(sourceDatabase, 'again');
    const initial = plan();
    expect(apply(initial).status).toBe(0);
    expect(apply(initial).stderr.trim()).toBe('PLAN_CHANGED');
    const next = plan();
    expect(next.tables.articles.insert).toBe(0);
    expect(next.tables.pmg_content.insert).toBe(0);
    const result = apply(next);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).inserted).toEqual({ articles: 0, pmg_content: 0 });
  });
});
