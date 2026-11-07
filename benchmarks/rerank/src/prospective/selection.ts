import { buildArticleExcerpt, RELEVANT_ARTICLE_EXCERPT_MAX_CHARS } from '@/lib/ai/agent-context';
import { fileSha, pathIn, readJson } from '../io';
import { assemble, measure } from '../metrics';
import type { FrozenPool } from '../pools';
import { variantContext } from '../ranking';
import { prospectiveCase, readCapture } from './cases';
import { loadNewCaseLabels } from './labels';

// PROSPECTIVE v1 — SELECTION.md §6, applied mechanically after the new-case
// labels were hashed. The caller supplies the clock (the case instant).

// Lexicon L, exactly as listed in SELECTION.md, matched with the semantics the
// recorded selection used: case-insensitive, whole terms bounded by a non-word
// character ([A-Za-z0-9_] are word characters), phrases with a single space.
const LEXICON = ['municipal', 'municipality', 'council', 'councillor', 'mayor', 'mayoral', 'ward', 'metro', 'service delivery', 'local government',
  'water', 'sewage', 'sewer', 'sanitation', 'electricity', 'refuse', 'waste', 'pothole', 'housing', 'by-law', 'tariff', 'rates'];

const isWordChar = (ch: string | undefined) => ch !== undefined && ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_');

function containsTerm(text: string, term: string): boolean {
  for (let i = 0; i + term.length <= text.length; i += 1) {
    if (isWordChar(text[i - 1]) || isWordChar(text[i + term.length])) continue;
    if (text.slice(i, i + term.length).toLowerCase() === term) return true;
  }
  return false;
}

/** Whether text contains any lexicon term as a whole, case-insensitive term. Linear per term; no backtracking pattern. */
export function matchesLexicon(text: string): boolean {
  return LEXICON.some((term) => containsTerm(text, term));
}

/** Markup removed the way the recorded selection removed it — a '<', at least one non-'>' character, then '>' —
 *  and whitespace runs collapsed to one space, trimmed. */
export function cleaned(text: string | null | undefined): string {
  const source = text ?? '';
  let out = '';
  let i = 0;
  while (i < source.length) {
    const close = source[i] === '<' ? source.indexOf('>', i + 1) : -1;
    if (close > i + 1) { out += ' '; i = close + 1; continue; }
    out += source[i];
    i += 1;
  }
  return out.split(/\s/).filter(Boolean).join(' ');
}

export type SelectionRow = { id: string; label: string; relevance: string; passage_window: string; body_chars: number; lexicon: boolean; d1_state: string; d1_tier: string };

const WRONG_FAMILY_LABELS = new Set(['municipal_other_province', 'wrong_province_content']);

/** SELECTION.md §6 rules S1–S5 and the assignment, over one pool's labelled rows. */
export function assignSelection<T extends SelectionRow>(rows: T[]) {
  const s1 = rows.filter((r) => r.label === 'municipal_in_province' && r.relevance === 'relevant' && r.passage_window === 'yes');
  const s2 = s1.filter((r) => r.body_chars >= 400);
  const s3 = rows.filter((r) => (r.relevance === 'not_relevant' || r.relevance === 'partial') && r.lexicon);
  const s4 = s2.filter((r) => r.d1_state !== 'passage');
  const s5 = rows.filter((r) => WRONG_FAMILY_LABELS.has(r.label) && r.d1_tier === 'local');
  const failed = [s1.length === 0 && 'S1', s2.length === 0 && 'S2', s3.length < 2 && 'S3'].filter((x): x is string => Boolean(x));
  let assignment = 'non_regression';
  if (failed.length > 0) assignment = 'excluded';
  else if (s4.length > 0) assignment = 'improvement';
  return { s1, s2, s3, s4, s5, failed, assignment };
}

export type AtInstant = <T>(iso: string, fn: () => T) => T;

export function selectNewCases(atInstant: AtInstant) {
  const poolsManifest = readJson<{ pools_sha256: Record<string, string>; exclusions_and_sizes: Record<string, { excluded: string[] }> }>(pathIn('prospective-v1/pools/manifest.json'));
  const capture = readCapture();
  const cases: Record<string, unknown> = {};
  for (const [caseId, poolSha] of Object.entries(poolsManifest.pools_sha256)) {
    const path = pathIn('prospective-v1/pools', `${caseId}.json`);
    if (fileSha(path) !== poolSha) throw new Error(`POOL_HASH_MISMATCH: ${caseId}`);
    const pool = readJson<FrozenPool>(path);
    const province = caseId.split('-')[1]!;
    const c = prospectiveCase(province, capture);
    const labels = loadNewCaseLabels(caseId);
    const { context, d1 } = atInstant(c.instantUtc, () => {
      const ctx = variantContext(pool, 'D1');
      return { context: ctx, d1: measure(c, pool, ctx, assemble(ctx)) };
    });
    const stateOf = (id: string) => d1.rendered.find((r) => r.id === id)?.state ?? 'not_in_request';
    const tierOf = (id: string) => context.top_articles.find((a) => a.id === id)?.evidence_tier ?? 'unknown';
    const rows = pool.candidates.map((x) => {
      const j = labels.get(x.id)!;
      const body = cleaned(x.row.content ?? x.row.summary);
      return {
        id: x.id, title: x.row.title, label: j.label, relevance: j.relevance, passage_window: j.passage_window,
        body_chars: body.length, lexicon: matchesLexicon(`${x.row.title} ${body}`), d1_state: stateOf(x.id), d1_tier: tierOf(x.id),
        excerpt_chars: (buildArticleExcerpt(x.row, RELEVANT_ARTICLE_EXCERPT_MAX_CHARS).excerpt ?? '').length,
      };
    });
    const { s1, s2, s3, s4, s5, failed, assignment } = assignSelection(rows);
    cases[caseId] = {
      province, pool_size: pool.candidates.length, assignment, failed_rules: failed,
      S1_reportable_municipal: s1.map((r) => r.id), S2_judgeable: s2.map((r) => r.id),
      S3_topic_distractors: s3.map((r) => r.id), S4_headroom_not_delivered_by_D1: s4.map((r) => ({ id: r.id, d1_state: r.d1_state, d1_tier: r.d1_tier })),
      S5_wrong_province_control_local_tier: s5.map((r) => r.id),
      d1_passages: d1.rendered.filter((r) => r.state === 'passage').map((r) => ({ id: r.id, chars: r.passage_chars, tier: r.tier, label: labels.get(r.id)?.label, relevance: labels.get(r.id)?.relevance })),
      candidates: rows,
    };
  }
  const excluded = Object.entries(poolsManifest.exclusions_and_sizes).filter(([, v]) => v.excluded.length > 0).map(([id, v]) => ({ id, ...v }));
  return {
    applied_after_labels_recorded: readJson<{ labels_recorded_utc: string }>(pathIn('prospective-v1/manifest.json')).labels_recorded_utc,
    T_utc: capture.T_utc, excluded_before_freezing: excluded, cases,
  };
}
