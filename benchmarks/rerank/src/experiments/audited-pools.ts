import { tagProvinces } from '@/lib/geo/tagger';
import { CASES, type Case } from '../cases';
import { fileSha, loadVerifiedPool, pathIn, readJson, type Manifest } from '../io';
import type { FrozenPool } from '../pools';
import { prospectiveCase, readCapture } from '../prospective/cases';
import { judgementsFor } from '../prospective/judgements';
import type { Judgement } from '../prospective/labels';

// Read-only access to the scope of geography-audit-v1: its 16 hash-checked pools
// and its hash-checked judgement record. Nothing here writes, and nothing here
// decides geography; outcomes follow RUBRIC.md from the stored judgements.

export const AUDIT_DIR = 'experiments/geo-eligible-v1/geography-audit';
export const PROSPECTIVE_POOLS = ['western_cape', 'gauteng', 'kwazulu_natal', 'eastern_cape', 'free_state', 'limpopo', 'mpumalanga', 'northern_cape']
  .map((p) => `P-${p}-20260912T2311Z`);
export const AUDIT_POOLS = ['R1-q3r1-frozen', 'R2a-wc-snapshot-0730', 'R2b-wc-snapshot-0945', 'R2c-wc-snapshot-1200', 'H1-broad-western-cape',
  'G1-gauteng-snapshot', 'J1-q1-fixture', 'J2-q1-with-distractors', ...PROSPECTIVE_POOLS];
export const RUBRIC_ELIGIBLE: ReadonlySet<string> = new Set(['primary', 'shared']);

export type LeadView = 'supports_local' | 'does_not_support' | 'uncertain';
export type PairJudgement = { lead_view: LeadView; eligibility_role?: string; mechanisms?: string[] };
export type ArticleJudgement = {
  sequence: number; article_id: string; title: string; event_provinces: string[]; scope: string; acting: string;
  incidental_places: Array<{ place: string; role: string }>; borderline: string | null; reviewer_place_knowledge: boolean;
  rationale: string; ambiguity: string | null; pairs: Record<string, PairJudgement>; upstream_tag_unsupported: string[];
};
export type AuditOutcome = 'correct_eligible' | 'false_local' | 'uncertain' | 'missed_local' | 'correct_ineligible';
export type LoadedPool = { id: string; c: Case; pool: FrozenPool; province: string; topic: Map<string, Judgement> | null };
export type AuditedPair = {
  key: string; article: string; province: string; classifier: string; pools: string[];
  judgement: ArticleJudgement; pair: PairJudgement; outcome: AuditOutcome;
};

const pools = new Map<string, LoadedPool>();

/** One audited pool, hash-checked against its manifest, with its topic labels where they exist (never used for geography). */
export function loadAuditedPool(id: string): LoadedPool {
  const hit = pools.get(id);
  if (hit) return hit;
  const prospective = id.startsWith('P-');
  let pool: FrozenPool;
  if (prospective) {
    const path = pathIn('prospective-v1/pools', `${id}.json`);
    const expected = readJson<{ pools_sha256: Record<string, string> }>(pathIn('prospective-v1/pools/manifest.json')).pools_sha256[id];
    if (fileSha(path) !== expected) throw new Error(`POOL_CHANGED: ${id}`);
    pool = readJson<FrozenPool>(path);
  } else {
    pool = loadVerifiedPool<FrozenPool>(id, readJson<Manifest>(pathIn('frozen/manifest.json')));
  }
  const c = prospective ? prospectiveCase(id.split('-')[1]!, readCapture()) : CASES.find((x) => x.id === id)!;
  const provinces = tagProvinces(pool.question);
  if (provinces.length !== 1) throw new Error(`NOT_A_SINGLE_PROVINCE_QUESTION: ${id}`);
  let topic: Map<string, Judgement> | null;
  try { topic = judgementsFor(id, pool.candidates.map((x) => x.id)).judgements; } catch { topic = null; }
  const loaded = { id, c, pool, province: provinces[0]!, topic };
  pools.set(id, loaded);
  return loaded;
}

let record: { articles: ArticleJudgement[] } | null = null;

/** The judgement record, only if it still hashes as the audit manifest recorded. */
export function auditRecord(): { articles: ArticleJudgement[] } {
  if (record) return record;
  const manifest = readJson<{ judgements_sha256: string }>(pathIn(AUDIT_DIR, 'manifest.json'));
  if (fileSha(pathIn(AUDIT_DIR, 'judgements.json')) !== manifest.judgements_sha256) throw new Error('AUDIT_JUDGEMENTS_CHANGED');
  record = readJson<{ articles: ArticleJudgement[] }>(pathIn(AUDIT_DIR, 'judgements.json'));
  return record;
}

export function auditOutcome(j: ArticleJudgement, province: string, classifier: string): AuditOutcome {
  if (j.scope === 'uncertain') return 'uncertain';
  const local = j.event_provinces.includes(province);
  if (RUBRIC_ELIGIBLE.has(classifier)) return local ? 'correct_eligible' : 'false_local';
  return local ? 'missed_local' : 'correct_ineligible';
}

/** Every audited article–query-province pair, keyed `${articleId}|${province}`, with the pools it occurs in. */
export function auditedPairs(): Map<string, AuditedPair> {
  const byArticle = new Map(auditRecord().articles.map((a) => [a.article_id, a]));
  const out = new Map<string, AuditedPair>();
  for (const id of AUDIT_POOLS) {
    const { pool, province } = loadAuditedPool(id);
    for (const x of pool.candidates) {
      const key = `${x.id}|${province}`;
      const existing = out.get(key);
      if (existing) {
        if (existing.classifier !== x.geo_focus) throw new Error(`CLASSIFIER_DIFFERS_ACROSS_POOLS: ${key}`);
        existing.pools.push(id);
        continue;
      }
      const judgement = byArticle.get(x.id);
      const pair = judgement?.pairs[province];
      if (!judgement || !pair) throw new Error(`UNJUDGED_PAIR: ${key}`);
      out.set(key, { key, article: x.id, province, classifier: x.geo_focus, pools: [id], judgement, pair, outcome: auditOutcome(judgement, province, x.geo_focus) });
    }
  }
  return out;
}
