import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { SynthArticle } from '@/__tests__/agent-eval/harness';
import { PACKAGE, type Case } from '../cases';

// PROSPECTIVE v1 — candidate new cases from the single read-only capture at T
// (prospective-v1/SELECTION.md). Kept apart from the original sixteen cases:
// nothing here changes CASES, the original frozen manifest or its labels.

export const PROSPECTIVE_DIR = resolve(PACKAGE, 'prospective-v1');
export const CORPUS_PATH = resolve(PROSPECTIVE_DIR, 'corpora/eligible-rows.json');

export const PROVINCE_NAMES: Record<string, string> = {
  western_cape: 'Western Cape', gauteng: 'Gauteng', kwazulu_natal: 'KwaZulu-Natal', eastern_cape: 'Eastern Cape',
  free_state: 'Free State', limpopo: 'Limpopo', mpumalanga: 'Mpumalanga', north_west: 'North West', northern_cape: 'Northern Cape',
};

type Row = Record<string, unknown> & { id: string; published_at: string | null; created_at?: string | null };
export type Capture = {
  T_utc: string;
  window_start_utc: string;
  limit_per_query: number;
  provinces: Record<string, { published_rows: number; unpublished_rows: number; saturated: boolean; rows: Row[] }>;
};

export const readCapture = (): Capture => JSON.parse(readFileSync(CORPUS_PATH, 'utf8')) as Capture;

const toSynth = (r: Row): SynthArticle => ({
  ...(r as object),
  ev: String(r.id).slice(0, 8),
  platform: (r.platform as string) ?? 'rss',
  summary: (r.summary as string | null) ?? null,
  created_at: (r.created_at as string) ?? (r.published_at as string),
  issue_categories: (r.issue_categories as string[]) ?? [],
  dominant_themes: (r.dominant_themes as string[]) ?? [],
  entity_mentions: (r.entity_mentions as SynthArticle['entity_mentions']) ?? [],
  province_tags: (r.province_tags as string[]) ?? [],
} as SynthArticle);

export const prospectiveCaseId = (province: string, tUtc: string) =>
  `P-${province}-${tUtc.slice(0, 16).replace(/[-:]/g, '')}Z`;

/** One local-government question per province, evaluated at T over that province's captured rows. */
export function prospectiveCase(province: string, capture: Capture = readCapture()): Case {
  return {
    id: prospectiveCaseId(province, capture.T_utc),
    kind: 'snapshot',
    description: `prospective-v1: ${PROVINCE_NAMES[province]} eligible rows captured read-only at ${capture.T_utc}`,
    question: `What local government issues are being reported in ${PROVINCE_NAMES[province]} today?`,
    rerankQuery: 'message',
    instantUtc: capture.T_utc,
    corpus: () => capture.provinces[province]!.rows.map(toSynth),
    designated: {},
    requiresFullLabels: true,
    requiredImprovement: [],
    mustKeepPassage: [],
  };
}
