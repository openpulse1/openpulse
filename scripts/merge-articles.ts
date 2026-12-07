import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, rename, unlink } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { ArticleMergeError, azureDatabase, databaseIdentity, localDatabase, openDatabase, type MergeDatabase } from './lib/article-merge-db';

/**
 * Connections are read from LOCAL_ARTICLE_MERGE_SOURCE and LOCAL_ARTICLE_MERGE_TARGET.
 * Run plan (the default), or apply <planHash> and type yes. Azure mode also requires
 * --target=azure --receipt=/absolute/path.json on both commands. Its target URL
 * carries the user only and its password is read from PGPASSWORD.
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

async function readRelationSchema(db: MergeDatabase, table: Table | 'rss_feeds') {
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
  return schema;
}

async function readSchema(db: MergeDatabase, table: Table) {
  const schema = await readRelationSchema(db, table);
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

function keyJoin(table: Table, rows: ReadonlyArray<{ key: KeyPart[] }>) {
  const { keys, keyTypes } = tables[table];
  const wanted = rows.map(row => Object.fromEntries(keys.map((key, index) => [key, row.key[index]])));
  return `JOIN jsonb_to_recordset(${sqlJson(JSON.stringify(wanted))}) AS wanted(${keyTypes}) USING (${keys.join(', ')})`;
}

function readSignatures(db: MergeDatabase, table: Table, rows?: ReadonlyArray<{ key: KeyPart[] }>) {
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
    ${rows ? keyJoin(table, rows) : ''}
    ORDER BY item.id;
  `);
}

async function readSnapshot(db: MergeDatabase, referenced?: string[]): Promise<Snapshot> {
  const articlesSchema = await readSchema(db, 'articles');
  const pmgSchema = await readSchema(db, 'pmg_content');
  const articles = await readSignatures(db, 'articles');
  const pmgContent = await readSignatures(db, 'pmg_content');
  const feedIds = referenced ?? referencedFeeds(articles);
  const feeds = await readFeeds(db, feedIds);
  return {
    tables: { articles, pmg_content: pmgContent },
    feeds: Object.fromEntries(feeds.map(feed => [feed.id, feed.urlSha256])),
    sha256: fingerprint({ articlesSchema, pmgSchema, articles, pmgContent, feeds }),
  };
}

function readFeeds(db: MergeDatabase, feedIds: string[]) {
  if (feedIds.length === 0) return Promise.resolve([]);
  return db.rows<Feed>(`
    SELECT jsonb_build_object('id', id, 'urlSha256', ${sqlSha('url')})
    FROM public.rss_feeds
    WHERE id IN (SELECT value::uuid FROM jsonb_array_elements_text(${sqlJson(JSON.stringify(feedIds))}))
    ORDER BY id;
  `);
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
  return db.rows<{ payload: string }>(`
    SELECT jsonb_build_object('payload', (${insertJson(table, 'item')})::text)
    FROM public.${table} item
    ${keyJoin(table, candidates)};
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

async function begin(db: MergeDatabase, mode: 'plan' | 'apply-source' | 'apply-target' | 'azure-target') {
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

const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const count = z.number().int().nonnegative();
const feedId = z.string().regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u);
const plannedRow = z.object({
  key: z.array(z.union([z.string(), z.number().int()])),
  rowSha256: digest,
});
const tablePlan = z.object({
  rows: z.array(plannedRow),
  keysHash: digest,
  counts: z.object({ sourceRows: count, insert: count, duplicate: count, invalidKey: count, missingForeignKey: count }),
});
const azurePlan = z.object({
  version: z.literal('article-merge-azure-v1'),
  sourceEndpointSha256: digest,
  targetEndpointSha256: digest,
  targetSchemaSha256: digest,
  missingTargetFeedIds: z.array(feedId),
  conflictingTargetFeedIds: z.array(feedId),
  tables: z.object({ articles: tablePlan, pmg_content: tablePlan }),
});
const tableResult = z.object({
  state: z.enum(['pending', 'commit_unconfirmed', 'committed', 'verified']),
  inserted: count,
  raced_duplicates: count.nullable(),
  missing: count.nullable(),
});
const applyResult = z.object({
  tables: z.object({ articles: tableResult, pmg_content: tableResult }),
  error: z.string().nullable(),
});
const azureReceipt = z.object({
  plan: azurePlan,
  planHash: digest,
  applications: z.array(applyResult),
});
type AzurePlan = z.infer<typeof azurePlan>;
type AzureReceipt = z.infer<typeof azureReceipt>;
type PlannedRow = z.infer<typeof plannedRow>;
type TableResult = z.infer<typeof tableResult>;
type ApplyResult = z.infer<typeof applyResult>;
type AzureConnection = ReturnType<typeof azureDatabase>;

function planDigest(plan: AzurePlan) {
  return fingerprint({
    version: plan.version,
    sourceEndpointSha256: plan.sourceEndpointSha256,
    targetEndpointSha256: plan.targetEndpointSha256,
    targetSchemaSha256: plan.targetSchemaSha256,
    missingTargetFeedIds: plan.missingTargetFeedIds,
    conflictingTargetFeedIds: plan.conflictingTargetFeedIds,
    rows: tableNames.map(table => plan.tables[table].rows.map(row => [row.key, row.rowSha256])),
  });
}

function planSummary({ plan, planHash }: AzureReceipt) {
  const countsFor = (table: Table) => ({
    ...plan.tables[table].counts, keysHash: plan.tables[table].keysHash,
  });
  return {
    planHash, sourceEndpointSha256: plan.sourceEndpointSha256, targetEndpointSha256: plan.targetEndpointSha256,
    targetSchemaSha256: plan.targetSchemaSha256,
    missingTargetFeeds: plan.missingTargetFeedIds.length, conflictingTargetFeeds: plan.conflictingTargetFeedIds.length,
    tables: { articles: countsFor('articles'), pmg_content: countsFor('pmg_content') },
  };
}

async function schemaFingerprint(db: MergeDatabase) {
  const articles = await readSchema(db, 'articles');
  const pmgContent = await readSchema(db, 'pmg_content');
  const feeds = await readRelationSchema(db, 'rss_feeds');
  const relations = await db.rows<unknown>(`
    SELECT jsonb_build_object(
      'table', rel.relname, 'owner', pg_get_userbyid(rel.relowner),
      'rls', rel.relrowsecurity, 'forceRls', rel.relforcerowsecurity,
      'indexes', coalesce((SELECT jsonb_agg(jsonb_build_array(
        pg_get_indexdef(idx.indexrelid), idx.indisvalid, idx.indisready, idx.indislive
      ) ORDER BY pg_get_indexdef(idx.indexrelid)) FROM pg_index idx WHERE idx.indrelid = rel.oid), '[]'::jsonb)
    ) FROM pg_class rel WHERE rel.oid IN
      ('public.articles'::regclass, 'public.pmg_content'::regclass, 'public.rss_feeds'::regclass)
    ORDER BY rel.relname;
  `);
  return fingerprint({ articles, pmgContent, feeds, relations });
}

function keyDigest(rows: PlannedRow[]) {
  return fingerprint(rows.map(row => row.key));
}

function validKey(table: Table, key: KeyPart[]): key is PlannedRow['key'] {
  return table === 'articles'
    ? key.length === 1 && typeof key[0] === 'string' && digest.safeParse(key[0]).success
    : key.length === 3 && typeof key[0] === 'string' && typeof key[1] === 'string' && Number.isInteger(key[2]);
}

function chunks<T>(rows: readonly T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let offset = 0; offset < rows.length; offset += size) batches.push(rows.slice(offset, offset + size));
  return batches;
}

async function presentKeys(db: MergeDatabase, table: Table, rows: ReadonlyArray<{ key: KeyPart[] }>) {
  const present = new Set<string>();
  for (const batch of chunks(rows, 200)) {
    const matching = await db.rows<KeyPart[]>(`
      SELECT ${keyJson(table, 'item')}
      FROM public.${table} AS item
      ${keyJoin(table, batch)};
    `);
    for (const key of matching) present.add(JSON.stringify(key));
  }
  return present;
}

async function feedProblems(source: MergeDatabase, target: MergeDatabase, ids: string[]) {
  const sourceFeeds = new Map((await readFeeds(source, ids)).map(feed => [feed.id, feed.urlSha256]));
  const targetFeeds = new Map((await readFeeds(target, ids)).map(feed => [feed.id, feed.urlSha256]));
  return {
    missingTargetFeedIds: ids.filter(id => !targetFeeds.has(id)).sort(),
    conflictingTargetFeedIds: ids.filter(id => targetFeeds.has(id) && targetFeeds.get(id) !== sourceFeeds.get(id)).sort(),
  };
}

async function planAzureTable(
  target: MergeDatabase, table: Table, sourceRows: RowSignature[], unavailableFeeds: Set<string>,
) {
  const valid = sourceRows.filter((row): row is RowSignature & PlannedRow => validKey(table, row.key));
  const present = await presentKeys(target, table, valid);
  const missing = valid.filter(row => !present.has(JSON.stringify(row.key)));
  const rows = missing.map(({ key, rowSha256 }) => ({ key, rowSha256 }));
  return {
    rows,
    keysHash: keyDigest(rows),
    counts: { sourceRows: sourceRows.length, insert: rows.length, duplicate: present.size,
      invalidKey: sourceRows.length - valid.length,
      missingForeignKey: missing.filter(row => row.feed && unavailableFeeds.has(row.feed)).length },
  };
}

async function planAzure(source: MergeDatabase, target: MergeDatabase, origin: Connection, endpoint: AzureConnection) {
  await begin(source, 'plan');
  await begin(target, 'plan');
  await readSchema(source, 'articles');
  await readSchema(source, 'pmg_content');
  const schema = await schemaFingerprint(target);
  const articles = await readSignatures(source, 'articles');
  const pmgContent = await readSignatures(source, 'pmg_content');
  const problems = await feedProblems(source, target, referencedFeeds(articles));
  const unavailable = new Set([...problems.missingTargetFeedIds, ...problems.conflictingTargetFeedIds]);
  const plan: AzurePlan = {
    version: 'article-merge-azure-v1',
    sourceEndpointSha256: fingerprint(databaseIdentity(origin)),
    targetEndpointSha256: fingerprint(databaseIdentity(endpoint)),
    targetSchemaSha256: schema,
    ...problems,
    tables: {
      articles: await planAzureTable(target, 'articles', articles, unavailable),
      pmg_content: await planAzureTable(target, 'pmg_content', pmgContent, unavailable),
    },
  };
  return { plan, planHash: planDigest(plan), applications: [] } satisfies AzureReceipt;
}

async function plannedSourceRows(db: MergeDatabase, table: Table, planned: PlannedRow[]) {
  await readSchema(db, table);
  const source: RowSignature[] = [];
  for (const batch of chunks(planned, 200)) source.push(...await readSignatures(db, table, batch));
  const expected = new Map(planned.map(row => [JSON.stringify(row.key), row.rowSha256]));
  if (source.length !== expected.size || source.some(row => expected.get(JSON.stringify(row.key)) !== row.rowSha256)) {
    throw new ArticleMergeError('PLAN_CHANGED');
  }
  return source;
}

async function insertAzureBatch(source: MergeDatabase, target: MergeDatabase, table: Table, rows: RowSignature[]) {
  const values = (await readPayloads(source, table, rows)).map(row => row.payload);
  assertPayloads(values.map(sha), rows.map(row => row.insertSha256));
  const columns = columnsOf(table);
  const inserted = await target.rows<{ key: KeyPart[]; sha: string }>(`
    WITH inserted AS (
      INSERT INTO public.${table} (${columns})
      SELECT ${columns} FROM jsonb_populate_recordset(NULL::public.${table}, ${sqlJson('[' + values.join(',') + ']')})
      ON CONFLICT DO NOTHING
      RETURNING *
    )
    SELECT jsonb_build_object('key', ${keyJson(table, 'inserted')},
      'sha', ${sqlSha('(' + insertJson(table, 'inserted') + ')')}) FROM inserted;
  `);
  const expected = new Map(rows.map(row => [JSON.stringify(row.key), row.insertSha256]));
  if (inserted.some(row => expected.get(JSON.stringify(row.key)) !== row.sha)) throw new ArticleMergeError('INSERT_MISMATCH');
  return inserted.map(row => JSON.stringify(row.key));
}

async function mergeAzureTable(
  source: MergeDatabase, target: MergeDatabase, plan: AzurePlan, table: Table, rows: RowSignature[], result: TableResult,
) {
  await begin(target, 'azure-target');
  // Stabilise the schema while permitting the row-exclusive locks used by ingestion.
  await target.execute('LOCK TABLE public.articles, public.pmg_content, public.rss_feeds IN SHARE UPDATE EXCLUSIVE MODE;');
  if (await schemaFingerprint(target) !== plan.targetSchemaSha256) throw new ArticleMergeError('PLAN_CHANGED');
  const feedIds = referencedFeeds(rows);
  const problems = await feedProblems(source, target, feedIds);
  if (problems.missingTargetFeedIds.length) throw new ArticleMergeError('MISSING_TARGET_FEED');
  if (problems.conflictingTargetFeedIds.length) throw new ArticleMergeError('FEED_IDENTITY_CONFLICT');

  const inserted = new Set<string>();
  for (const batch of chunks(rows, 100)) {
    for (const key of await insertAzureBatch(source, target, table, batch)) inserted.add(key);
  }
  await source.execute('SELECT 1;');
  result.state = 'commit_unconfirmed';
  await target.execute('COMMIT;');
  result.state = 'committed';
  result.inserted = inserted.size;

  await begin(target, 'plan');
  const present = await presentKeys(target, table, plan.tables[table].rows);
  await target.execute('COMMIT;');
  result.missing = rows.length - present.size;
  result.raced_duplicates = [...present].filter(key => !inserted.has(key)).length;
  result.state = 'verified';
}

const pendingTable = (): TableResult => ({ state: 'pending', inserted: 0, raced_duplicates: null, missing: null });

async function applyAzure(source: MergeDatabase, target: MergeDatabase, plan: AzurePlan, result: ApplyResult) {
  await begin(source, 'apply-source');
  const articles = await plannedSourceRows(source, 'articles', plan.tables.articles.rows);
  const pmgContent = await plannedSourceRows(source, 'pmg_content', plan.tables.pmg_content.rows);
  await mergeAzureTable(source, target, plan, 'articles', articles, result.tables.articles);
  await mergeAzureTable(source, target, plan, 'pmg_content', pmgContent, result.tables.pmg_content);
  if (result.tables.articles.missing || result.tables.pmg_content.missing) throw new ArticleMergeError('MISSING_TARGET_ROWS');
}

async function readReceipt(path: string): Promise<AzureReceipt> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error();
      const receipt = azureReceipt.parse(JSON.parse(await file.readFile('utf8')));
      for (const table of tableNames) {
        const { rows, keysHash } = receipt.plan.tables[table];
        if (rows.some(row => !validKey(table, row.key)) || keyDigest(rows) !== keysHash
          || new Set(rows.map(row => JSON.stringify(row.key))).size !== rows.length) throw new Error();
      }
      if (planDigest(receipt.plan) !== receipt.planHash) throw new Error();
      return receipt;
    } finally {
      await file.close();
    }
  } catch {
    throw new ArticleMergeError('INVALID_RECEIPT');
  }
}

async function writeReceipt(path: string, receipt: AzureReceipt, replacing: boolean) {
  const temp = path + '.' + randomUUID();
  let created = false;
  try {
    const file = await open(temp, 'wx', 0o600);
    created = true;
    try {
      await file.writeFile(JSON.stringify(receipt, null, 2) + '\n');
      await file.sync();
    } finally {
      await file.close();
    }
    if (replacing) await rename(temp, path);
    else await link(temp, path);
  } catch {
    throw new ArticleMergeError('RECEIPT_WRITE_FAILED');
  } finally {
    if (created) await unlink(temp).catch(() => {});
  }
}

type OpenAzureTarget = (connection: AzureConnection) => MergeDatabase;

async function withAzureDatabases<T>(
  origin: Connection, endpoint: AzureConnection, openTarget: OpenAzureTarget,
  work: (source: MergeDatabase, target: MergeDatabase) => Promise<T>,
) {
  const source = openDatabase(origin);
  try {
    const target = openTarget(endpoint);
    try {
      return await work(source, target);
    } finally {
      await target.close();
    }
  } finally {
    await source.close();
  }
}

async function applyAzureReceipt(
  path: string, expectedPlan: string, origin: Connection, endpoint: AzureConnection, openTarget: OpenAzureTarget,
) {
  await confirmation();
  const lockPath = path + '.lock';
  const lock = await open(lockPath, 'wx', 0o600).catch(() => { throw new ArticleMergeError('RECEIPT_BUSY'); });
  try {
    const receipt = await readReceipt(path);
    const plan = receipt.plan;
    if (receipt.planHash !== expectedPlan || plan.sourceEndpointSha256 !== fingerprint(databaseIdentity(origin))
      || plan.targetEndpointSha256 !== fingerprint(databaseIdentity(endpoint))) throw new ArticleMergeError('PLAN_CHANGED');
    const result: ApplyResult = { tables: { articles: pendingTable(), pmg_content: pendingTable() }, error: null };
    try {
      if (plan.missingTargetFeedIds.length) throw new ArticleMergeError('MISSING_TARGET_FEED');
      if (plan.conflictingTargetFeedIds.length) throw new ArticleMergeError('FEED_IDENTITY_CONFLICT');
      await withAzureDatabases(origin, endpoint, openTarget, (source, target) => applyAzure(source, target, plan, result));
    } catch (error) {
      result.error = error instanceof ArticleMergeError ? error.code : 'MERGE_ERROR';
    }
    receipt.applications.push(result);
    try {
      await writeReceipt(path, receipt, true);
    } catch {
      return { planHash: receipt.planHash, ...result, error: 'RECEIPT_WRITE_FAILED' };
    }
    return { planHash: receipt.planHash, ...result };
  } finally {
    await lock.close();
    await unlink(lockPath);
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

async function runArticleMerge(args: string[], testOpenAzureTarget?: OpenAzureTarget) {
  const positional = args.filter(arg => !arg.startsWith('--'));
  const flags = args.filter(arg => arg.startsWith('--'));
  const [mode = 'plan', planHash, ...extra] = positional;
  const isAzure = flags.includes('--target=azure');
  const receipts = flags.filter(flag => flag.startsWith('--receipt='));
  if (!['plan', 'apply'].includes(mode) || extra.length || (mode === 'plan' && planHash !== undefined)
    || (flags.length > 0 && (!isAzure || receipts.length > 1 || flags.length !== 1 + receipts.length))) {
    throw new ArticleMergeError('INVALID_MODE');
  }
  const source = localDatabase(process.env.LOCAL_ARTICLE_MERGE_SOURCE);
  if (isAzure) {
    const target = azureDatabase(process.env.LOCAL_ARTICLE_MERGE_TARGET, process.env.PGPASSWORD, process.env.PGSSLMODE);
    const path = receipts[0]?.slice('--receipt='.length);
    if (!path || !isAbsolute(path) || path.includes('\0')) throw new ArticleMergeError('RECEIPT_REQUIRED');
    // The connector is injected only by in-process tests. The CLI always opens the validated endpoint.
    const openTarget = testOpenAzureTarget ?? openDatabase;
    if (mode === 'apply') return applyAzureReceipt(path, requiredPlanHash(planHash), source, target, openTarget);
    const receipt = await withAzureDatabases(source, target, openTarget, (local, live) => planAzure(local, live, source, target));
    await writeReceipt(path, receipt, false);
    return planSummary(receipt);
  }

  const target = localDatabase(process.env.LOCAL_ARTICLE_MERGE_TARGET);
  if (source.port === target.port && source.database === target.database) throw new ArticleMergeError('SAME_DATABASE');
  if (mode === 'apply') {
    const approved = requiredPlanHash(planHash);
    await confirmation();
    return merge(source, target, approved);
  }
  return merge(source, target, undefined);
}

function requiredPlanHash(value: string | undefined) {
  if (!value || !digest.safeParse(value).success) throw new ArticleMergeError('PLAN_HASH_REQUIRED');
  return value;
}

export async function articleMergeCli(args: string[], testOpenAzureTarget?: OpenAzureTarget) {
  try {
    const report = await runArticleMerge(args, testOpenAzureTarget);
    console.log(JSON.stringify(report));
    if ('error' in report && report.error) {
      console.error(report.error);
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof ArticleMergeError ? error.code : 'MERGE_ERROR');
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void articleMergeCli(process.argv.slice(2));
}
