import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fileSha, pathIn, readJson } from '../src/io';
import type { Capture } from '../src/prospective/cases';
import { readCapture } from '../src/prospective/cases';
import {
  CAPTURE_FIELDS, CAPTURE_LIMIT, CAPTURE_PROVINCES, CAPTURE_WINDOW_MS, captureBoundaryProblems, captureEligibleRows, captureGate,
  postgrestReadOnlyClient, preFreezeExclusions, type CaptureRow, type ReadOnlyClient, type ReadOnlyQuery,
} from '../src/prospective/capture';
import { assignSelection, cleaned, matchesLexicon, type SelectionRow } from '../src/prospective/selection';

// OFFLINE checks of the prospective capture and selection boundaries. No test
// here opens a connection (the package's offline guard would refuse one), and
// the gated production-read runner is never loaded.

type Call = { method: string; args: unknown[] };

/** A client that records every call and answers from `respond`. It has no write surface at all. */
function recordingClient(respond: (calls: Call[]) => { data: CaptureRow[] | null; error: { code?: string } | null }) {
  const queries: Call[][] = [];
  const query = (calls: Call[]): ReadOnlyQuery => {
    const step = (method: string) => (...args: unknown[]) => { calls.push({ method, args }); return query(calls); };
    return {
      neq: step('neq'), gte: step('gte'), is: step('is'), filter: step('filter'), limit: step('limit'),
      then: (onFulfilled, onRejected) => Promise.resolve(respond(calls)).then(onFulfilled, onRejected),
    };
  };
  const client: ReadOnlyClient = {
    from: (table) => {
      const calls: Call[] = [{ method: 'from', args: [table] }];
      queries.push(calls);
      return { select: (fields) => { calls.push({ method: 'select', args: [fields] }); return query(calls); } };
    },
  };
  return { client, queries };
}

const T = Date.parse('2026-09-12T23:11:21.077Z');
const START = new Date(T - CAPTURE_WINDOW_MS).toISOString();

describe('capture query construction (recording client)', () => {
  it('issues exactly two select-only queries per province with the specified filters, window and limit', async () => {
    const { client, queries } = recordingClient(() => ({ data: [], error: null }));
    await captureEligibleRows(client, T);
    expect(queries).toHaveLength(18);
    CAPTURE_PROVINCES.forEach((province, k) => {
      expect(queries[2 * k]).toEqual([
        { method: 'from', args: ['articles'] }, { method: 'select', args: [CAPTURE_FIELDS] }, { method: 'neq', args: ['platform', 'bluesky'] },
        { method: 'gte', args: ['published_at', START] }, { method: 'filter', args: ['province_tags', 'ov', `{${province}}`] }, { method: 'limit', args: [CAPTURE_LIMIT] },
      ]);
      expect(queries[2 * k + 1]).toEqual([
        { method: 'from', args: ['articles'] }, { method: 'select', args: [CAPTURE_FIELDS] }, { method: 'neq', args: ['platform', 'bluesky'] },
        { method: 'is', args: ['published_at', null] }, { method: 'gte', args: ['created_at', START] }, { method: 'filter', args: ['province_tags', 'ov', `{${province}}`] }, { method: 'limit', args: [CAPTURE_LIMIT] },
      ]);
    });
    expect(new Set(queries.flat().map((c) => c.method))).toEqual(new Set(['from', 'select', 'neq', 'gte', 'is', 'filter', 'limit']));
  });

  it('marks a province saturated when a query returns its full limit', async () => {
    const full = Array.from({ length: CAPTURE_LIMIT }, (_, i) => ({ id: `r${i}`, platform: 'rss', published_at: START, province_tags: ['gauteng'] }));
    const { client } = recordingClient((calls) => ({ data: calls.some((c) => c.method === 'filter' && c.args[2] === '{gauteng}') && !calls.some((c) => c.method === 'is') ? full : [], error: null }));
    const capture = await captureEligibleRows(client, T);
    expect(capture.provinces.gauteng!.saturated).toBe(true);
    expect(capture.provinces.limpopo!.saturated).toBe(false);
    expect(preFreezeExclusions('gauteng', capture.provinces.gauteng!)).toEqual(['X3']);
  });

  it('fails whole on a read error, returning no partial capture', async () => {
    const { client } = recordingClient((calls) => (calls.some((c) => c.args[2] === '{limpopo}') ? { data: null, error: { code: '42501' } } : { data: [], error: null }));
    await expect(captureEligibleRows(client, T)).rejects.toThrow(/CAPTURE_READ_FAILED: limpopo: 42501/);
  });
});

describe('capture transport and gate', () => {
  it('the PostgREST client sends GET only, with no body, and encodes the same filters as query parameters', async () => {
    const requests: Array<{ url: string; init: unknown }> = [];
    const client = postgrestReadOnlyClient('https://example.test/', 'key', async (url, init) => {
      requests.push({ url, init });
      return { ok: true, status: 200, json: async () => [] };
    });
    await captureEligibleRows(client, T);
    expect(requests).toHaveLength(18);
    for (const r of requests) expect(r.init).toEqual({ method: 'GET', headers: { apikey: 'key', Authorization: 'Bearer key', Accept: 'application/json' } });
    const first = new URL(requests[0]!.url);
    expect(first.pathname).toBe('/rest/v1/articles');
    expect([...first.searchParams.entries()]).toEqual([
      ['select', CAPTURE_FIELDS.replace(/\s+/g, '')], ['platform', 'neq.bluesky'], ['published_at', `gte.${START}`], ['province_tags', 'ov.{western_cape}'], ['limit', '1000'],
    ]);
    expect([...new URL(requests[1]!.url).searchParams.entries()]).toEqual([
      ['select', CAPTURE_FIELDS.replace(/\s+/g, '')], ['platform', 'neq.bluesky'], ['published_at', 'is.null'], ['created_at', `gte.${START}`], ['province_tags', 'ov.{western_cape}'], ['limit', '1000'],
    ]);
  });

  it('a non-2xx response is a read error', async () => {
    const client = postgrestReadOnlyClient('https://example.test', 'key', async () => ({ ok: false, status: 401, json: async () => ({}) }));
    await expect(captureEligibleRows(client, T)).rejects.toThrow(/CAPTURE_READ_FAILED: western_cape: 401/);
  });

  it('the production read stays closed unless both explicit settings are present', () => {
    expect(captureGate({})).toEqual({ open: false, reason: 'RERANK_PRODUCTION_READ=1 is not set' });
    expect(captureGate({ RERANK_PRODUCTION_READ: '1' }).open).toBe(false);
    expect(captureGate({ RERANK_PRODUCTION_READ: '1', RERANK_PRODUCTION_READ_SCOPE: 'articles:*' }).open).toBe(false);
    expect(captureGate({ RERANK_PRODUCTION_READ: 'true', RERANK_PRODUCTION_READ_SCOPE: 'articles:select' }).open).toBe(false);
    expect(captureGate({ RERANK_PRODUCTION_READ: '1', RERANK_PRODUCTION_READ_SCOPE: 'articles:select' })).toEqual({ open: true });
    expect(captureGate(process.env).open, 'offline validation must never run with the production-read gate open').toBe(false);
  });

  it('the live runner is isolated: no ordinary config or script loads it, and it skips behind the gate', () => {
    const config = readFileSync(pathIn('vitest.config.mts'), 'utf8');
    expect(config).toMatch(/include: \['validate\/\*\*\/\*\.spec\.ts', 'run\/\*\*\/\*\.spec\.ts', 'exploratory\/\*\*\/\*\.spec\.ts', 'experiments\/\*\*\/\*\.spec\.ts'\]/);
    const scripts = readJson<{ scripts: Record<string, string> }>(pathIn('package.json')).scripts;
    for (const [name, command] of Object.entries(scripts)) {
      if (name !== 'capture:prospective:live' && name !== 'typecheck:capture') expect(command, name).not.toMatch(/capture/);
    }
    expect(scripts['capture:prospective:live']).toContain('prospective-v1/capture/vitest.capture.mts');
    expect(readFileSync(pathIn('prospective-v1/capture/vitest.capture.mts'), 'utf8')).toContain("include: ['prospective-v1/capture/read-only-snapshot.live.spec.ts']");
    expect(readFileSync(pathIn('prospective-v1/capture/read-only-snapshot.live.spec.ts'), 'utf8')).toContain('describe.skipIf(!gate.open)');
  });
});

describe('the recorded capture honours its boundaries', () => {
  it('the frozen 2026-09-12 capture passes every boundary check', () => {
    expect(captureBoundaryProblems(readCapture())).toEqual([]);
  });

  it('each boundary violation is detected', () => {
    const base = readCapture();
    const mutate = (change: (c: Capture) => void) => { const copy = structuredClone(base); change(copy); return captureBoundaryProblems(copy); };
    const gp = (c: Capture) => c.provinces.gauteng!;
    expect(mutate((c) => { gp(c).rows[0] = { ...gp(c).rows[0]!, platform: 'bluesky' }; })).toEqual([expect.stringMatching(/gauteng .*: bluesky row/)]);
    expect(mutate((c) => { gp(c).rows[0] = { ...gp(c).rows[0]!, province_tags: ['limpopo'] }; })).toEqual([expect.stringMatching(/gauteng .*: not tagged gauteng/)]);
    expect(mutate((c) => { gp(c).rows[0] = { ...gp(c).rows[0]!, published_at: new Date(Date.parse(c.window_start_utc) - 1).toISOString() }; }))
      .toEqual([expect.stringMatching(/gauteng .*: published before the window/)]);
    expect(mutate((c) => { gp(c).rows[0] = { ...gp(c).rows[0]!, published_at: c.window_start_utc }; })).toEqual([]);
    expect(mutate((c) => { gp(c).rows.push({ ...gp(c).rows[0]! }); gp(c).published_rows += 1; })).toEqual(['gauteng: duplicate rows']);
    expect(mutate((c) => { gp(c).saturated = true; })).toEqual(['gauteng: saturation flag inconsistent with counts']);
    expect(mutate((c) => { c.window_start_utc = new Date(Date.parse(c.T_utc) - CAPTURE_WINDOW_MS - 1).toISOString(); })).toContain('window is not exactly 24 hours before T');
    expect(mutate((c) => { delete c.provinces.north_west; })).toContain('provinces differ from the nine specified');
  });

  it('an unpublished row is admitted only if it was created inside the window', () => {
    const base = readCapture();
    const withRow = (created: string | null) => {
      const copy = structuredClone(base);
      const side = copy.provinces.limpopo!;
      side.rows.push({ id: 'unpublished', platform: 'rss', published_at: null, created_at: created, province_tags: ['limpopo'] });
      side.unpublished_rows += 1;
      return captureBoundaryProblems(copy);
    };
    expect(withRow(base.window_start_utc)).toEqual([]);
    expect(withRow(new Date(Date.parse(base.window_start_utc) - 1).toISOString())).toEqual(['limpopo unpublished: unpublished row created before the window']);
    expect(withRow(null)).toEqual(['limpopo unpublished: unpublished row created before the window']);
  });

  it('pre-freeze exclusions reproduce the recorded ones, and the thresholds sit where SELECTION.md puts them', () => {
    const capture = readCapture();
    const recorded = readJson<{ exclusions_and_sizes: Record<string, { province: string; excluded: string[] }> }>(pathIn('prospective-v1/pools/manifest.json')).exclusions_and_sizes;
    for (const entry of Object.values(recorded)) expect(preFreezeExclusions(entry.province, capture.provinces[entry.province]!), entry.province).toEqual(entry.excluded);
    expect(preFreezeExclusions('limpopo', { rows: Array.from({ length: 4 }), saturated: false })).toEqual(['X2']);
    expect(preFreezeExclusions('limpopo', { rows: Array.from({ length: 5 }), saturated: false })).toEqual([]);
    expect(preFreezeExclusions('limpopo', { rows: Array.from({ length: 5 }), saturated: false }, 'What is happening in Limpopo and Gauteng today?')).toEqual(['X1']);
  });
});

describe('selection rule boundaries (SELECTION.md §6)', () => {
  const row = (over: Partial<SelectionRow>): SelectionRow => ({
    id: 'x', label: 'geography_only', relevance: 'not_relevant', passage_window: 'n/a', body_chars: 1_000, lexicon: false, d1_state: 'passage', d1_tier: 'local', ...over,
  });
  const target = (over: Partial<SelectionRow> = {}) => row({ id: 't', label: 'municipal_in_province', relevance: 'relevant', passage_window: 'yes', ...over });
  const distractors = (n: number) => Array.from({ length: n }, (_, i) => row({ id: `d${i}`, relevance: i % 2 ? 'partial' : 'not_relevant', lexicon: true }));

  it('S1 needs all three of class, relevance and window', () => {
    expect(assignSelection([target(), ...distractors(2)]).failed).toEqual([]);
    for (const miss of [{ label: 'other' }, { relevance: 'partial' }, { passage_window: 'partial' }]) {
      expect(assignSelection([target(miss), ...distractors(2)]).failed, JSON.stringify(miss)).toEqual(['S1', 'S2']);
    }
  });

  it('S2 admits 400 characters and refuses 399', () => {
    expect(assignSelection([target({ body_chars: 400 }), ...distractors(2)]).failed).toEqual([]);
    expect(assignSelection([target({ body_chars: 399 }), ...distractors(2)]).failed).toEqual(['S2']);
  });

  it('S3 needs two lexicon-matching distractors; a lexicon-matching relevant article is not one', () => {
    expect(assignSelection([target(), ...distractors(1)]).failed).toEqual(['S3']);
    expect(assignSelection([target(), ...distractors(1), row({ id: 'r', relevance: 'relevant', lexicon: true })]).failed).toEqual(['S3']);
    expect(assignSelection([target(), ...distractors(1), row({ id: 'n', lexicon: false })]).failed).toEqual(['S3']);
  });

  it('S4 decides improvement vs non-regression only by whether D1 delivered a qualifying target; S5 is recorded, not required', () => {
    expect(assignSelection([target({ d1_state: 'passage' }), ...distractors(2)]).assignment).toBe('non_regression');
    expect(assignSelection([target({ d1_state: 'without_passage' }), ...distractors(2)]).assignment).toBe('improvement');
    expect(assignSelection([target({ d1_state: 'not_in_request' }), ...distractors(2)]).assignment).toBe('improvement');
    expect(assignSelection([target({ d1_state: 'without_passage', body_chars: 399 }), target({ id: 't2' }), ...distractors(2)]).assignment).toBe('non_regression');
    const withControl = assignSelection([target(), ...distractors(2), row({ id: 'w', label: 'municipal_other_province', d1_tier: 'local' })]);
    expect([withControl.assignment, withControl.s5.map((r) => r.id)]).toEqual(['non_regression', ['w']]);
  });

  it('lexicon matching is whole-term and case-insensitive, with a single-space phrase, as the recorded selection matched', () => {
    const cases: Array<[string, boolean]> = [
      ['Ward 5 residents', true], ['awarded a tender', false], ['a new wardrobe', false], ['ward2', false], ['_ward', false],
      ['BY-LAW enforcement', true], ['service delivery protest', true], ['service  delivery', false], ['service-delivery', false],
      ['local government elections', true], ['local-government', false], ['councillors met', false], ['Municipality', true],
      ['water-borne illness', true], ['ratesetter', false], ['Rates rise', true],
    ];
    // Oracle: the recorded selection's pattern, rebuilt from the SELECTION.md list.
    const terms = ['municipal', 'municipality', 'council', 'councillor', 'mayor', 'mayoral', 'ward', 'metro', 'service delivery', 'local government', 'water', 'sewage', 'sewer', 'sanitation', 'electricity', 'refuse', 'waste', 'pothole', 'housing', 'by-law', 'tariff', 'rates'];
    const oracle = new RegExp(`\\b(${terms.join('|')})\\b`, 'i');
    for (const [text, expected] of cases) {
      expect(matchesLexicon(text), text).toBe(expected);
      expect(oracle.test(text), `oracle ${text}`).toBe(expected);
    }
    for (const side of Object.values(readCapture().provinces)) {
      for (const r of side.rows) {
        const text = `${String(r.title)} ${cleaned((r.content ?? r.summary) as string | null)}`;
        expect(matchesLexicon(text), String(r.id)).toBe(oracle.test(text));
      }
    }
  });

  it('markup cleaning removes complete tags only and collapses whitespace', () => {
    expect(cleaned('<p>Council</p>\n\n<b>met</b>')).toBe('Council met');
    expect(cleaned('a < b and c > d')).toBe('a d');
    expect(cleaned('a <> b')).toBe('a <> b');
    expect(cleaned('unterminated < tag')).toBe('unterminated < tag');
    expect(cleaned(null)).toBe('');
  });
});

describe('capture provenance', () => {
  it('the script that produced the frozen corpus is preserved byte-for-byte, and its query parameters equal the module\'s', () => {
    const path = pathIn('prospective-v1/capture/executed/read-only-snapshot.2026-09-12T2311Z.test.ts.txt');
    expect(fileSha(path)).toBe('d2e29bccf92d6b0a80d5d307d3c313c2e19da3692f5ef31b9609bcda73263b41');
    const text = readFileSync(path, 'utf8');
    expect(text).toContain(`const FIELDS = '${CAPTURE_FIELDS}';`);
    const quoted = CAPTURE_PROVINCES.map((p) => `'${p}'`).join(', ');
    expect(text).toContain(`const PROVINCES = [${quoted}];`);
    expect(text).toContain('const LIMIT = 1000;');
    expect(text).toContain('new Date(T - 24 * 3600_000)');
    for (const fragment of [".neq('platform', 'bluesky')", ".gte('published_at', start)", ".is('published_at', null)", ".gte('created_at', start)", ".filter('province_tags', 'ov', `{${p}}`)", '.limit(LIMIT)']) {
      expect(text, fragment).toContain(fragment);
    }
    for (const write of ['.insert(', '.update(', '.upsert(', '.delete(', '.rpc(']) expect(text).not.toContain(write);
  });
});
