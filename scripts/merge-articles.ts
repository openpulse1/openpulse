import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ArticleMergeError, databaseIdentity, localDatabase, openDatabase, type MergeDatabase } from './lib/article-merge-db';

/**
 * Connections are read from LOCAL_ARTICLE_MERGE_SOURCE and LOCAL_ARTICLE_MERGE_TARGET.
 * Run plan (the default) for the counts and receipt, or apply <planHash> and type yes.
 * Only loopback is admitted. The writer assigns UUIDs, retains source timestamps,
 * and leaves generated full-text search data to the target.
 */
const tables = {
  articles: {
    keys: ['url_hash'],
    keyTypes: 'url_hash text',
    columns: [
      'url', 'url_hash', 'title', 'content', 'summary', 'author', 'published_at', 'source_feed_id',
      'source_name', 'source_tier', 'entity_mentions', 'dominant_themes', 'issue_categories', 'classifier_stage',
      'classifier_confidence', 'model_used', 'processing_error', 'retry_count', 'created_at', 'updated_at',
      'last_retry_at', 'metadata', 'platform', 'province_tags', 'municipality_tags',
    ],
    generated: [],
    unique: ['PRIMARY KEY (id)', 'UNIQUE (url)', 'UNIQUE (url_hash)'],
    foreign: ['FOREIGN KEY (source_feed_id) REFERENCES public.rss_feeds(id) ON DELETE SET NULL'],
    compared: ['title', 'content', 'summary'],
  },
  pmg_content: {
    keys: ['pmg_id', 'content_type', 'chunk_index'],
    keyTypes: 'pmg_id text, content_type text, chunk_index integer',
    columns: [
      'pmg_id', 'content_type', 'title', 'body', 'committee_name', 'is_premium_committee', 'published_at',
      'source_url', 'source_attribution', 'ingested_at', 'chunk_index', 'total_chunks',
    ],
    generated: ['fts'],
    unique: ['PRIMARY KEY (id)', 'UNIQUE (pmg_id, content_type, chunk_index)'],
    foreign: [],
    compared: ['title', 'body'],
  },
} as const;
type Table = keyof typeof tables;
const tableNames: Table[] = ['articles', 'pmg_content'];
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const fingerprint = (value: unknown) => sha(JSON.stringify(value));
const sqlSha = (data: string) => "encode(sha256(convert_to(" + data + "::text, 'UTF8')), 'hex')";
const sqlJson = (value: string) => "convert_from(decode('" + Buffer.from(value).toString('hex') + "', 'hex'), 'UTF8')::jsonb";
const columnsOf = (table: Table) => tables[table].columns.join(', ');
const insertJson = (table: Table, alias: string) =>
  'to_jsonb(' + alias + ') - ARRAY[' + ['id', ...tables[table].generated].map(name => "'" + name + "'").join(', ') + ']';
const keyJson = (table: Table, alias: string) => 'jsonb_build_array(' + tables[table].keys.map(key => alias + '.' + key).join(', ') + ')';

type Column = { name: string; type: string; generated: string; identity: string; default: string | null };
type Schema = {
  kind: string;
  columns: Column[];
  constraints: Array<{ type: string; name: string; definition: string; validated: boolean }>;
  triggers: Array<{ name: string; enabled: string; inserts: boolean; definition: string; function: string }>;
  rules: number;
};
type KeyPart = string | number | null;
type RowSignature = {
  key: KeyPart[];
  rowSha256: string;
  insertSha256: string;
  textSha256: string;
  urlSha256: string | null;
  feed: string | null;
};
type Feed = { id: string; urlSha256: string };
type Snapshot = {
  tables: Record<Table, RowSignature[]>;
  feeds: Record<string, string>;
  sha256: string;
};

async function readSchema(db: MergeDatabase, table: Table) {
  const [schema] = await db.rows<Schema>(`
    SELECT jsonb_build_object(
      'kind', rel.relkind,
      'columns', (SELECT jsonb_agg(jsonb_build_object(
        'name', attr.attname, 'type', format_type(attr.atttypid, attr.atttypmod),
        'generated', attr.attgenerated, 'identity', attr.attidentity,
        'default', pg_get_expr(def.adbin, def.adrelid), 'required', attr.attnotnull
      ) ORDER BY attr.attname) FROM pg_attribute attr
        LEFT JOIN pg_attrdef def ON def.adrelid = attr.attrelid AND def.adnum = attr.attnum
        WHERE attr.attrelid = rel.oid AND attr.attnum > 0 AND NOT attr.attisdropped),
      'constraints', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'type', con.contype, 'name', con.conname, 'definition', pg_get_constraintdef(con.oid), 'validated', con.convalidated
      ) ORDER BY con.conname) FROM pg_constraint con WHERE con.conrelid = rel.oid), '[]'::jsonb),
      'triggers', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'name', trg.tgname, 'enabled', trg.tgenabled, 'inserts', (trg.tgtype & 4) <> 0,
        'definition', pg_get_triggerdef(trg.oid), 'function', pg_get_functiondef(trg.tgfoid)
      ) ORDER BY trg.tgname) FROM pg_trigger trg WHERE trg.tgrelid = rel.oid AND NOT trg.tgisinternal), '[]'::jsonb),
      'rules', (SELECT count(*) FROM pg_rewrite rewrite WHERE rewrite.ev_class = rel.oid)
    )
    FROM pg_class rel WHERE rel.oid = 'public.${table}'::regclass;
  `);
  assertSchema(table, schema);
  return schema;
}

function assertSchema(table: Table, schema: Schema | undefined) {
  if (schema?.kind !== 'r' || schema.rules !== 0
    || schema.triggers.some(trigger => trigger.inserts && trigger.enabled !== 'D')) {
    throw new ArticleMergeError('SCHEMA_MISMATCH');
  }
  const { columns, generated, unique, foreign } = tables[table];
  const expected = ['id', ...columns, ...generated].sort();
  const actual = schema.columns.map(column => column.name).sort();
  const generatedColumns = schema.columns.filter(column => column.generated === 's').map(column => column.name);
  const id = schema.columns.find(column => column.name === 'id');
  if (JSON.stringify(actual) !== JSON.stringify(expected)
    || JSON.stringify(generatedColumns) !== JSON.stringify(generated)
    || schema.columns.some(column => column.identity)
    || id?.type !== 'uuid' || id.default !== 'gen_random_uuid()') {
    throw new ArticleMergeError('SCHEMA_MISMATCH');
  }

  const definitions = (types: string[]) => schema.constraints
    .filter(constraint => types.includes(constraint.type)).map(constraint => constraint.definition).sort();
  if (JSON.stringify(definitions(['p', 'u'])) !== JSON.stringify([...unique].sort())
    || JSON.stringify(definitions(['f'])) !== JSON.stringify(foreign)
    || schema.constraints.some(constraint => constraint.type === 'f' && !constraint.validated)) {
    throw new ArticleMergeError('SCHEMA_MISMATCH');
  }
}

function readSignatures(db: MergeDatabase, table: Table) {
  const compared = tables[table].compared.map(column => 'item.' + column).join(', ');
  const urlHash = table === 'articles' ? sqlSha('item.url') : 'null';
  const feed = table === 'articles' ? 'item.source_feed_id' : 'null';
  return db.rows<RowSignature>(`
    SELECT jsonb_build_object(
      'key', ${keyJson(table, 'item')},
      'rowSha256', ${sqlSha('to_jsonb(item)')},
      'insertSha256', ${sqlSha('(' + insertJson(table, 'item') + ')')},
      'textSha256', ${sqlSha('jsonb_build_array(' + compared + ')')},
      'urlSha256', ${urlHash},
      'feed', ${feed}
    )
    FROM public.${table} AS item
    ORDER BY item.id;
  `);
}

async function readSnapshot(db: MergeDatabase, referenced?: string[]): Promise<Snapshot> {
  const articlesSchema = await readSchema(db, 'articles');
  const pmgSchema = await readSchema(db, 'pmg_content');
  const articles = await readSignatures(db, 'articles');
  const pmgContent = await readSignatures(db, 'pmg_content');
  const feedIds = referenced ?? referencedFeeds(articles);
  const feeds = feedIds.length ? await db.rows<Feed>(`
    SELECT jsonb_build_object('id', id, 'urlSha256', ${sqlSha('url')})
    FROM public.rss_feeds
    WHERE id IN (SELECT value::uuid FROM jsonb_array_elements_text(${sqlJson(JSON.stringify(feedIds))}))
    ORDER BY id;
  `) : [];
  return {
    tables: { articles, pmg_content: pmgContent },
    feeds: Object.fromEntries(feeds.map(feed => [feed.id, feed.urlSha256])),
    sha256: fingerprint({ articlesSchema, pmgSchema, articles, pmgContent, feeds }),
  };
}

function referencedFeeds(articles: RowSignature[]) {
  return [...new Set(articles.flatMap(row => row.feed === null ? [] : [row.feed]))];
}

type Reason = 'TEXT_CONFLICT' | 'URL_KEY_CONFLICT' | 'MISSING_TARGET_FEED' | 'FEED_IDENTITY_CONFLICT' | 'NULL_CHUNK_INDEX';
type Issue = { table: Table; keySha256: string; reason: Reason };

function targetLookups(existing: RowSignature[]) {
  return {
    keys: new Map(existing.map(row => [JSON.stringify(row.key), row])),
    urls: new Set(existing.flatMap(row => row.urlSha256 === null ? [] : [row.urlSha256])),
  };
}

function rowIssue(row: RowSignature, target: ReturnType<typeof targetLookups>, sourceFeeds: Snapshot['feeds'],
  targetFeeds: Snapshot['feeds']): Reason | 'duplicate' | null {
  if (row.key.includes(null)) return 'NULL_CHUNK_INDEX';
  const match = target.keys.get(JSON.stringify(row.key));
  if (match) {
    if (match.urlSha256 !== row.urlSha256) return 'URL_KEY_CONFLICT';
    return match.textSha256 === row.textSha256 ? 'duplicate' : 'TEXT_CONFLICT';
  }
  if (row.urlSha256 && target.urls.has(row.urlSha256)) return 'URL_KEY_CONFLICT';
  if (row.feed) {
    if (!targetFeeds[row.feed]) return 'MISSING_TARGET_FEED';
    if (sourceFeeds[row.feed] !== targetFeeds[row.feed]) return 'FEED_IDENTITY_CONFLICT';
  }
  return null;
}

function planTable(table: Table, source: Snapshot, target: Snapshot) {
  const rows = source.tables[table];
  const existing = target.tables[table];
  const lookup = targetLookups(existing);
  const candidates: RowSignature[] = [];
  const issues: Issue[] = [];
  const counts = { sourceRows: rows.length, targetRows: existing.length, insert: 0, duplicate: 0,
    conflict: 0, missingForeignKey: 0, invalidKey: 0 };
  for (const row of rows) {
    const outcome = rowIssue(row, lookup, source.feeds, target.feeds);
    if (!outcome) {
      candidates.push(row);
      counts.insert += 1;
    } else if (outcome === 'duplicate') {
      counts.duplicate += 1;
    } else {
      issues.push({ table, keySha256: fingerprint(row.key), reason: outcome });
      if (outcome === 'NULL_CHUNK_INDEX') counts.invalidKey += 1;
      else if (outcome === 'MISSING_TARGET_FEED' || outcome === 'FEED_IDENTITY_CONFLICT') counts.missingForeignKey += 1;
      else counts.conflict += 1;
    }
  }
  const insertSha256 = fingerprint(candidates.map(row => [row.key, row.insertSha256]));
  return { counts: { ...counts, insertSha256 }, issues, candidates };
}

type Connection = ReturnType<typeof localDatabase>;

function planMerge(source: Snapshot, target: Snapshot, sourceConnection: Connection, targetConnection: Connection) {
  const articles = planTable('articles', source, target);
  const pmgContent = planTable('pmg_content', source, target);
  const receipt = {
    version: 'article-merge-v1',
    sourceSha256: source.sha256, targetSha256: target.sha256,
    sourceEndpointSha256: fingerprint(databaseIdentity(sourceConnection)),
    targetEndpointSha256: fingerprint(databaseIdentity(targetConnection)),
    tables: { articles: articles.counts, pmg_content: pmgContent.counts },
    issues: [...articles.issues, ...pmgContent.issues],
  };
  return {
    receipt: { ...receipt, planHash: fingerprint(receipt) },
    candidates: { articles: articles.candidates, pmg_content: pmgContent.candidates },
  };
}

async function readPayloads(db: MergeDatabase, table: Table, candidates: RowSignature[]) {
  const { keys, keyTypes } = tables[table];
  const wanted = candidates.map(row => Object.fromEntries(keys.map((key, index) => [key, row.key[index]])));
  return db.rows<{ payload: string }>(`
    SELECT jsonb_build_object('payload', (${insertJson(table, 'item')})::text)
    FROM public.${table} item
    JOIN jsonb_to_recordset(${sqlJson(JSON.stringify(wanted))}) AS wanted(${keyTypes})
      USING (${keys.join(', ')});
  `);
}

function assertPayloads(actual: string[], expected: string[]) {
  if (JSON.stringify(actual.sort()) !== JSON.stringify(expected.sort())) {
    throw new ArticleMergeError('INSERT_MISMATCH');
  }
}

async function insertBatch(source: MergeDatabase, target: MergeDatabase, table: Table, rows: RowSignature[]) {
  const expected = rows.map(row => row.insertSha256);
  const values = (await readPayloads(source, table, rows)).map(row => row.payload);
  assertPayloads(values.map(sha), [...expected]);
  const columns = columnsOf(table);
  const inserted = await target.rows<string>(`
    WITH inserted AS (
      INSERT INTO public.${table} (${columns})
      SELECT ${columns} FROM jsonb_populate_recordset(NULL::public.${table}, ${sqlJson('[' + values.join(',') + ']')})
      RETURNING *
    )
    SELECT to_jsonb(${sqlSha('(' + insertJson(table, 'inserted') + ')')}) FROM inserted;
  `);
  assertPayloads(inserted, expected);
}

async function begin(db: MergeDatabase, mode: 'plan' | 'apply-source' | 'apply-target') {
  const transaction = mode === 'plan' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;' : 'BEGIN;';
  await db.execute(transaction + `
    SET LOCAL search_path TO pg_catalog;
    SET LOCAL row_security TO off;
    SET LOCAL TimeZone TO 'UTC';
    SET LOCAL DateStyle TO 'ISO, YMD';
    SET LOCAL extra_float_digits TO 3;
    SET LOCAL statement_timeout TO '120s';
    SET LOCAL lock_timeout TO '5s';
    SET LOCAL idle_in_transaction_session_timeout TO '10min';
  `);
  if (mode === 'apply-source') await db.execute('LOCK TABLE public.articles, public.pmg_content, public.rss_feeds IN SHARE MODE;');
  if (mode === 'apply-target') {
    await db.execute('LOCK TABLE public.articles, public.pmg_content IN SHARE ROW EXCLUSIVE MODE; LOCK TABLE public.rss_feeds IN SHARE MODE;');
  }
  const [settings] = await db.rows<{ replication: string }>("SELECT jsonb_build_object('replication', current_setting('session_replication_role'));");
  if (settings?.replication !== 'origin') throw new ArticleMergeError('SCHEMA_MISMATCH');
}

async function merge(sourceConnection: Connection, targetConnection: Connection, expectedPlan: string | undefined) {
  const source = openDatabase(sourceConnection);
  const target = openDatabase(targetConnection);
  try {
    await begin(source, expectedPlan ? 'apply-source' : 'plan');
    await begin(target, expectedPlan ? 'apply-target' : 'plan');
    const sourceSnapshot = await readSnapshot(source);
    const targetSnapshot = await readSnapshot(target, referencedFeeds(sourceSnapshot.tables.articles));
    const { receipt, candidates } = planMerge(sourceSnapshot, targetSnapshot, sourceConnection, targetConnection);
    if (expectedPlan === undefined) return receipt;
    if (receipt.planHash !== expectedPlan) throw new ArticleMergeError('PLAN_CHANGED');

    for (const table of tableNames) {
      const rows = candidates[table];
      for (let offset = 0; offset < rows.length; offset += 100) {
        await insertBatch(source, target, table, rows.slice(offset, offset + 100));
      }
    }
    // Keep the source locks through the target commit and require the source
    // session to still be open before committing.
    await source.execute('SELECT 1;');
    await target.execute('COMMIT;');
    return { planHash: receipt.planHash, inserted: { articles: candidates.articles.length, pmg_content: candidates.pmg_content.length } };
  } finally {
    await Promise.all([target.close(), source.close()]);
  }
}

async function confirmation() {
  if (process.stdin.isTTY) process.stderr.write('Type yes to apply this plan.\n');
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    const answer = await reader[Symbol.asyncIterator]().next();
    if (answer.value !== 'yes') throw new ArticleMergeError('CONFIRMATION_REQUIRED');
  } finally {
    reader.close();
  }
}

async function main([mode = 'plan', planHash, ...extra]: string[]) {
  if (!['plan', 'apply'].includes(mode) || extra.length || (mode === 'plan' && planHash !== undefined)) {
    throw new ArticleMergeError('INVALID_MODE');
  }
  const source = localDatabase(process.env.LOCAL_ARTICLE_MERGE_SOURCE);
  const target = localDatabase(process.env.LOCAL_ARTICLE_MERGE_TARGET);
  if (source.port === target.port && source.database === target.database) throw new ArticleMergeError('SAME_DATABASE');
  if (mode === 'apply') {
    if (!planHash || !/^[0-9a-f]{64}$/u.test(planHash)) throw new ArticleMergeError('PLAN_HASH_REQUIRED');
    await confirmation();
  }
  const report = await merge(source, target, mode === 'apply' ? planHash : undefined);
  console.log(JSON.stringify(report));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof ArticleMergeError ? error.code : 'MERGE_ERROR');
    process.exitCode = 1;
  });
}
