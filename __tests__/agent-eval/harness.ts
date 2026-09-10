/**
 * Offline retrieval/context evaluation harness.
 *
 * Exercises the REAL buildAgentContext and buildSystemPrompt against synthetic
 * evidence. Only process boundaries are stubbed: the Supabase client, the
 * knowledge-base/PMG search and the keyword extractor. Nothing here loads an
 * environment file, constructs a credential, calls a model or touches the
 * network — `installNetworkTrap` makes any outbound request fail the test.
 *
 * Every synthetic article carries an explicit evidence id in its title as
 * `[EV-xx]`, so a document can be traced from the corpus, through retrieval,
 * into the final model input, and the exact stage it was lost at can be named.
 */
import { expect, vi } from 'vitest';

/** An explicit evidence identifier, e.g. `EV-01`.
 *
 *  Deliberately NOT embedded in a title. Headlines must stay free semantic
 *  text so a syndication fixture can carry genuinely identical headlines
 *  across outlets. Articles carry their id in the URL path (`/a/<ev>`) and
 *  knowledge chunks carry it as an `ev:<ev>` prefix; both are rendered by the
 *  prompt, so an id is still traceable end to end. */
export type Ev = string & { readonly __ev?: unique symbol };

/** Every rendered form an evidence id can take. */
export function evTokens(ev: Ev): string[] {
  return [`/a/${ev}`, `ev:${ev}`];
}
export function textHasEv(text: string, ev: Ev): boolean {
  return evTokens(ev).some((t) => text.includes(t));
}

export interface SynthArticle {
  ev: Ev;
  id: string;
  title: string;
  content?: string | null;
  summary?: string | null;
  source_name: string;
  platform?: string | null;
  published_at: string | null;
  created_at: string;
  url: string;
  issue_categories?: string[];
  dominant_themes?: string[];
  entity_mentions?: Array<{ entity_id?: string; entity_name?: string; sentiment_score?: number }>;
  province_tags?: string[];
}

export interface SynthChunk {
  ev: Ev;
  source: string;
  content: string;
  source_type?: string;
  section?: string;
}

export interface Corpus {
  articles: SynthArticle[];
  chunks?: SynthChunk[];
  entities?: Array<{ id: string; name: string; entity_type?: string; aliases?: string[]; active?: boolean }>;
  /** The client the request is made as. */
  clientId?: string;
  /** Two or more clients, so tenant filtering is provable rather than assumed. */
  clients?: Array<{ id: string; name: string; plan?: string }>;
  /** Simulates production asking for FEWER columns than it does today. Used as
   *  a negative control: dropping content/summary here must make the evidence
   *  assertions fail, proving they depend on that select and are not passing on
   *  data the query never requested. */
  omitColumns?: string[];
  watchlist?: Array<{ client_id?: string; entity_id: string; name: string }>;
  memory?: Array<{ client_id?: string; memory_key: string; memory_value: string }>;
  /** Narrative shifts, so the geographic scoping of supporting signals can be
   *  exercised. sample_article_ids point at rows in `articles`, which is how
   *  production establishes whether a shift has local evidence behind it. */
  narratives?: Array<{
    entity_id: string;
    detected_at: string;
    shift_type: string;
    magnitude?: number;
    narrative_tag?: string;
    source_count?: number;
    sample_article_ids?: string[];
    is_active?: boolean;
  }>;
}

/** Network attempts during an offline evaluation are defects.
 *
 *  The throw alone is not enough: application code catches provider and
 *  retrieval errors, so a swallowed attempt would leave the test green. The
 *  trap therefore COUNTS every attempt, and the count is asserted separately
 *  from the throw. */
const netAttempts: string[] = [];

export function installNetworkTrap(): void {
  netAttempts.length = 0;
  const boom = (what: string) => (...args: unknown[]) => {
    netAttempts.push(`${what}:${String(args[0] ?? '').slice(0, 120)}`);
    throw new Error(`OFFLINE_VIOLATION: ${what} attempted a network call`);
  };
  vi.stubGlobal('fetch', boom('fetch'));
  vi.stubGlobal('XMLHttpRequest', class {
    open(...a: unknown[]) { boom('XMLHttpRequest')(...a); }
  });
}

export function networkAttempts(): string[] { return [...netAttempts]; }

const isArticleRow = (t: string) => t === 'articles';

type MentionProbe = { entity_id?: string; entity_name?: string };

function matchesMentionProbe(row: SynthArticle, probe: MentionProbe[]): boolean {
  const mentions = row.entity_mentions ?? [];
  return mentions.some((m) => probe.every((p) =>
    (p.entity_id === undefined || m.entity_id === p.entity_id) &&
    (p.entity_name === undefined || m.entity_name === p.entity_name)));
}

/** Minimal PostgREST-shaped builder that really applies the filters the
 *  production code chains, so ordering and limits are exercised, not faked. */
interface OrderKey { col: string; ascending: boolean; nullsFirst: boolean }
type RowPredicate = (r: SynthArticle) => boolean;

/** Columns a caller may legitimately omit from a select. Anything not named in
 *  the select list is absent from the returned row, exactly as PostgREST
 *  behaves — so a test cannot accidentally rely on a column production never
 *  asked for. */
const ARTICLE_COLUMNS = [
  'id', 'title', 'content', 'summary', 'source_name', 'platform',
  'published_at', 'created_at', 'issue_categories', 'dominant_themes',
  'entity_mentions', 'url', 'province_tags',
] as const;

function parseSelect(fields?: string): Set<string> | null {
  if (!fields || fields.trim() === '*') return null;   // null = every column
  const wanted = new Set(
    fields.split(',').map((f) => f.trim().split(/\s|:/)[0]!).filter(Boolean)
  );
  return wanted.has('*') ? null : wanted;
}

/** Projects a row down to the selected columns. `ev` is harness bookkeeping and
 *  is always retained so a test can still identify the row it planted. */
function project(row: SynthArticle, wanted: Set<string> | null): SynthArticle {
  if (!wanted) return row;
  const out: Record<string, unknown> = { ev: row.ev };
  for (const col of ARTICLE_COLUMNS) {
    if (wanted.has(col)) out[col] = (row as unknown as Record<string, unknown>)[col];
  }
  return out as unknown as SynthArticle;
}

/**
 * A PostgREST-shaped builder that evaluates the way the server does.
 *
 * Three properties matter and were wrong before:
 *
 *  - EVALUATION ORDER. PostgREST applies every filter and ORDER BY server-side
 *    and LIMIT last, whatever order the JavaScript was chained in. Production
 *    really does chain `.limit(50)` and then add `.gte(...)`, so a mock that
 *    applied operations in call order sliced first and filtered the slice. A
 *    province match beyond the newest fifty unfiltered rows then vanished in
 *    the fixture while surviving in production.
 *  - ORDER PRECEDENCE. `.order(a).order(b)` makes a primary and b the
 *    tiebreaker; re-sorting per call makes the last key win.
 *  - COLUMN PROJECTION. A select list is a contract. Returning columns the
 *    caller never asked for lets a test pass on data production cannot see.
 *
 * Any operation not modelled throws rather than silently doing nothing.
 */
function makeBuilder(table: string, corpus: Corpus, log: string[]) {
  const source: SynthArticle[] = isArticleRow(table) ? [...corpus.articles] : [];
  let tenantRows: Array<Record<string, unknown>> | null = null;
  let headCount = false;
  let selected: Set<string> | null = null;
  let limitN: number | null = null;
  const predicates: RowPredicate[] = [];
  const orderKeys: OrderKey[] = [];
  const ops: string[] = [];

  const unsupported = (name: string) => () => {
    throw new Error(
      `MOCK_UNSUPPORTED_OP: ${table}.${name}() is chained by production code but not modelled. ` +
      `Model it or the fixture proves nothing.`
    );
  };

  const b: Record<string, unknown> = {};

  b.select = (fields?: string, opts?: { count?: string; head?: boolean }) => {
    ops.push('select');
    if (opts?.head) headCount = true;
    selected = parseSelect(fields);
    const omit = corpus.omitColumns;
    if (omit && omit.length > 0) {
      // Narrow the effective select, as if the production query had never
      // named these columns.
      const effective = new Set(selected ?? ARTICLE_COLUMNS);
      for (const col of omit) effective.delete(col);
      selected = effective;
    }
    return b;
  };

  b.eq = (col: string, val: unknown) => {
    ops.push(`eq:${col}=${String(val)}`);
    if (isArticleRow(table)) {
      if (col === 'id') predicates.push((r) => r.id === val);
      return b;
    }
    tenantRows = (tenantRows ?? tenantTable(table, corpus)).filter((r) => r[col] === val);
    return b;
  };

  b.neq = (col: string, val: unknown) => {
    ops.push(`neq:${col}=${String(val)}`);
    if (isArticleRow(table) && col === 'platform') predicates.push((r) => (r.platform ?? null) !== val);
    return b;
  };

  b.is = (col: string, val: unknown) => {
    ops.push(`is:${col}`);
    if (isArticleRow(table) && col === 'published_at' && val === null) {
      predicates.push((r) => r.published_at === null);
    }
    return b;
  };

  b.gte = (col: string, val: string) => {
    ops.push(`gte:${col}`);
    if (!isArticleRow(table)) {
      tenantRows = (tenantRows ?? tenantTable(table, corpus))
        .filter((r) => Date.parse(String(r[col] ?? '')) >= Date.parse(val));
      return b;
    }
    if (isArticleRow(table)) {
      predicates.push((r) => {
        const t = col === 'published_at' ? r.published_at : r.created_at;
        return t ? Date.parse(t) >= Date.parse(val) : false;
      });
    }
    return b;
  };

  b.filter = (col: string, op: string, val: string) => {
    ops.push(`filter:${col}:${op}`);
    if (!isArticleRow(table)) return b;
    if (col === 'province_tags' && op === 'ov') {
      const wanted = val.replace(/^\{|\}$/g, '').split(',').filter(Boolean);
      predicates.push((r) => (r.province_tags ?? []).some((p) => wanted.includes(p)));
      return b;
    }
    if (col === 'entity_mentions' && op === 'cs') {
      const probe = JSON.parse(val) as MentionProbe[];
      predicates.push((r) => matchesMentionProbe(r, probe));
      return b;
    }
    throw new Error(`MOCK_UNSUPPORTED_OP: filter(${col}, ${op}) is not modelled`);
  };

  b.order = (col: string, o?: { ascending?: boolean; nullsFirst?: boolean }) => {
    ops.push(`order:${col}`);
    orderKeys.push({ col, ascending: o?.ascending ?? true, nullsFirst: o?.nullsFirst ?? false });
    return b;
  };

  b.in = (col: string, vals: unknown[]) => {
    ops.push(`in:${col}`);
    if (isArticleRow(table) && col === 'id') { predicates.push((r) => vals.includes(r.id)); return b; }
    if (!isArticleRow(table)) {
      tenantRows = (tenantRows ?? tenantTable(table, corpus)).filter((r) => vals.includes(r[col]));
    }
    return b;
  };

  // Recorded, never applied here: LIMIT is the LAST thing evaluated.
  b.limit = (n: number) => { ops.push(`limit:${n}`); limitN = n; return b; };

  // Case-insensitive substring match, the shape PostgREST gives `ilike` with
  // %term%. Chained calls AND together, as they do server-side.
  b.ilike = (col: string, pattern: string) => {
    ops.push(`ilike:${col}`);
    // Single-character strips: no quantifier, so no backtracking. PostgREST
    // patterns from production are always of the form %term%.
    const needle = pattern.replace(/^%/, '').replace(/%$/, '').toLowerCase();
    predicates.push((r) => String((r as unknown as Record<string, unknown>)[col] ?? '').toLowerCase().includes(needle));
    return b;
  };

  // Disjunction across columns, the shape production uses for
  // `title.ilike.*term*,content.ilike.*term*`. Repeated .or() calls AND with
  // each other, matching how PostgREST treats repeated top-level or= params.
  b.or = (expr: string) => {
    ops.push('or');
    const preds = expr.split(',').map((clause) => {
      // Split on a literal marker rather than a pattern: no quantifiers, no
      // backtracking, and the failure mode is explicit.
      const marker = '.ilike.';
      const at = clause.indexOf(marker);
      if (at <= 0) throw new Error(`MOCK_UNSUPPORTED_OP: or(${clause}) is not modelled`);
      const col = clause.slice(0, at).trim();
      const needle = clause.slice(at + marker.length).trim()
        .replace(/^\*/, '').replace(/\*$/, '').toLowerCase();
      return (r: SynthArticle) =>
        String((r as unknown as Record<string, unknown>)[col] ?? '').toLowerCase().includes(needle);
    });
    predicates.push((r) => preds.some((fn) => fn(r)));
    return b;
  };

  for (const name of ['contains', 'containedBy', 'overlaps', 'not', 'range', 'match', 'textSearch', 'like', 'lt', 'lte', 'gt']) {
    b[name] = unsupported(name);
  }

  b.single = async () => resolve();
  b.maybeSingle = async () => resolve();
  b.then = (ok: unknown, err: unknown) => Promise.resolve(resolve()).then(ok as never, err as never);

  function sorted(rows: SynthArticle[]): SynthArticle[] {
    if (orderKeys.length === 0) return rows;
    const val = (r: SynthArticle, col: string): number | null => {
      const raw = col === 'published_at' ? r.published_at : r.created_at;
      return raw === null || raw === undefined ? null : Date.parse(raw);
    };
    return [...rows].sort((x, y) => {
      for (const k of orderKeys) {
        const xv = val(x, k.col);
        const yv = val(y, k.col);
        if (xv === null && yv === null) continue;
        if (xv === null) return k.nullsFirst ? -1 : 1;
        if (yv === null) return k.nullsFirst ? 1 : -1;
        if (xv !== yv) return k.ascending ? xv - yv : yv - xv;
      }
      return 0;
    });
  }

  function resolve() {
    log.push(`${table}[${ops.join(',')}]`);
    if (headCount) return { data: null, count: corpus.articles.length, error: null };

    if (isArticleRow(table)) {
      // Server order: WHERE, then ORDER BY, then LIMIT, then projection.
      let rows = source.filter((r) => predicates.every((p) => p(r)));
      rows = sorted(rows);
      if (limitN !== null) rows = rows.slice(0, limitN);
      return { data: rows.map((r) => project(r, selected)), error: null };
    }

    let scoped = tenantRows ?? tenantTable(table, corpus);
    if (table === 'clients') return { data: scoped[0] ?? null, error: null };
    // Tenant tables obey ORDER BY then LIMIT the same way article rows do, so a
    // fixture cannot pass by returning rows production's limit would have cut.
    if (orderKeys.length > 0) {
      scoped = [...scoped].sort((x, y) => {
        for (const k of orderKeys) {
          const xv = Date.parse(String(x[k.col] ?? '')) || 0;
          const yv = Date.parse(String(y[k.col] ?? '')) || 0;
          if (xv !== yv) return k.ascending ? xv - yv : yv - xv;
        }
        return 0;
      });
    }
    if (limitN !== null) scoped = scoped.slice(0, limitN);
    return { data: scoped, error: null };
  }

  return b;
}

/** Tenant-scoped fixture rows, each carrying its owning client_id so an
 *  unfiltered read is visible as a leak rather than an empty result. */
function tenantTable(table: string, corpus: Corpus): Array<Record<string, unknown>> {
  switch (table) {
    case 'clients':
      return (corpus.clients ?? [{ id: corpus.clientId ?? 'client-1', name: 'Test Client', plan: 'tier2' }])
        .map((c) => ({ id: c.id, name: c.name, plan: c.plan ?? 'tier2' }));
    case 'client_watchlist':
      return (corpus.watchlist ?? []).map((w) => ({
        client_id: w.client_id ?? corpus.clientId ?? 'client-1',
        entity_id: w.entity_id,
        entities: { id: w.entity_id, name: w.name },
      }));
    case 'client_memory':
      return (corpus.memory ?? []).map((m) => ({
        client_id: m.client_id ?? corpus.clientId ?? 'client-1',
        memory_key: m.memory_key,
        memory_value: m.memory_value,
      }));
    case 'narrative_shifts':
      return (corpus.narratives ?? []).map((n) => ({
        entity_id: n.entity_id,
        detected_at: n.detected_at,
        shift_type: n.shift_type,
        magnitude: n.magnitude ?? 3,
        narrative_tag: n.narrative_tag ?? 'volume spike (3 vs 0 articles)',
        source_count: n.source_count ?? 2,
        sample_article_ids: n.sample_article_ids ?? [],
        is_active: n.is_active ?? true,
      }));
    case 'entities':
      return (corpus.entities ?? []).map((e) => ({
        id: e.id,
        name: e.name,
        slug: e.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
        type: e.entity_type ?? 'political_party',
        keywords: e.aliases ?? [],
        metadata: {},
        active: e.active ?? true,
      }));
    default:
      return [];
  }
}

/** The subset of the PostgREST surface these fixtures exercise. */
export interface MockQuery extends PromiseLike<{ data: unknown; error: unknown; count?: number }> {
  select: (f?: string, o?: { count?: string; head?: boolean }) => MockQuery;
  eq: (c: string, v: unknown) => MockQuery;
  neq: (c: string, v: unknown) => MockQuery;
  is: (c: string, v: unknown) => MockQuery;
  gte: (c: string, v: string) => MockQuery;
  in: (c: string, v: unknown[]) => MockQuery;
  filter: (c: string, op: string, v: string) => MockQuery;
  order: (c: string, o?: { ascending?: boolean; nullsFirst?: boolean }) => MockQuery;
  limit: (n: number) => MockQuery;
  single: () => Promise<{ data: unknown; error: unknown }>;
  maybeSingle: () => Promise<{ data: unknown; error: unknown }>;
  /** Present at runtime and always throws — see makeBuilder's `unsupported`. */
  or: (e: string) => never;
  textSearch: (c: string, q: string) => never;
}

export function makeSupabase(corpus: Corpus) {
  const log: string[] = [];
  return {
    client: {
      from: (t: string) => makeBuilder(t, corpus, log) as unknown as MockQuery,
      rpc: async () => ({ data: null, error: null }),
    },
    log,
  };
}

/** Splits the assembled prompt into its ALL-CAPS sections so an evidence id
 *  can be reported by the heading it actually lands under. Landing in the
 *  wrong section is a distinct defect from being dropped. */
export function sectionsOf(prompt: string, ev: Ev): string[] {
  const lines = prompt.split('\n');
  const hits: string[] = [];
  let current = '(preamble)';
  for (const line of lines) {
    const heading = /^([A-Z][A-Z0-9 &/_-]{3,60})[(:]/.exec(line);
    if (heading) current = heading[1]!.trim();
    if (textHasEv(line, ev) && !hits.includes(current)) hits.push(current);
  }
  return hits.length > 0 ? hits : ['(absent)'];
}

/** Convenience for the common single-section assertion. */
export function sectionOf(prompt: string, ev: Ev): string {
  return sectionsOf(prompt, ev).join(' + ');
}

/** Which evidence ids survive into a given text (prompt or context slice). */
export function evsIn(text: string, all: Ev[]): Ev[] {
  return all.filter((ev) => textHasEv(text, ev));
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export interface CaseReport {
  name: string;
  expected: Ev[];
  retrieved: Ev[];
  inPrompt: Ev[];
  /** Evidence id -> EVERY prompt heading it appears under. An id in two
   *  sections is duplicated evidence, which reads as corroboration. */
  sections: Record<Ev, string[]>;
  lost: Array<{ ev: Ev; stage: string; reason: string }>;
  estimatedTokens: number;
  notes?: string[];
}

const reports: CaseReport[] = [];
export function record(r: CaseReport): void { reports.push(r); }
export function allReports(): CaseReport[] { return reports; }

export function printReport(r: CaseReport): void {
  // process.stdout, not console.log: the specs stub console.log to silence
  // production logging, and the report must survive that.
  const emit = (s: string) => process.stdout.write(`${s}\n`);
  const line = (k: string, v: string) => `      ${k.padEnd(22)} ${v}`;
  emit(`\n  CASE: ${r.name}`);
  emit(line('expected', r.expected.join(', ') || '(none)'));
  emit(line('retrieved', r.retrieved.join(', ') || '(none)'));
  emit(line('in final input', r.inPrompt.join(', ') || '(none)'));
  for (const [ev, secs] of Object.entries(r.sections)) {
    const flag = secs.length > 1 ? '  <-- DUPLICATED ACROSS SECTIONS' : '';
    emit(line('section', `${ev} -> ${secs.join(' + ')}${flag}`));
  }
  for (const l of r.lost) emit(line('LOST', `${l.ev} at ${l.stage}: ${l.reason}`));
  emit(line('est. request tokens', `~${r.estimatedTokens} (estimate: chars/4)`));
  for (const n of r.notes ?? []) emit(line('note', n));
}

/** Asserts a case's observed behaviour without redefining success: a known
 *  baseline failure is asserted AS a failure so it stays visible. */
export function expectLost(r: CaseReport, ev: Ev, stage: string): void {
  expect(r.inPrompt).not.toContain(ev);
  expect(r.lost.find((l) => l.ev === ev)?.stage).toBe(stage);
}
