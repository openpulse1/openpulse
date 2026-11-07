import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { SynthArticle } from '@/__tests__/agent-eval/harness';

export const REPO = resolve(__dirname, '../../..');
export const PACKAGE = resolve(__dirname, '..');

/**
 * Candidate labels. Assigned BEFORE any Cohere output exists. The designated
 * labels below come from the case records written for Q3-R1, Q3-R3 and Q3-R4;
 * they were written after the deterministic scorer had been seen, which is
 * stated rather than hidden — they are blind to Cohere, not to D1.
 */
export type Label =
  | 'municipal_in_province'
  | 'municipal_other_province'
  | 'wrong_province_content'
  | 'geography_only'
  | 'headline_only'
  | 'q1_figures'
  | 'other';

/** Geographic-classification mistakes already on record. They are NOT fixed
 *  by any variant — tiers come from classifyGeoFocus in all of them — and are
 *  reported for every variant so a ranker that promotes one is visible. */
export const KNOWN_GEO_MISTAKES: Record<string, { province: string; note: string }> = {
  'f4b4cad5-b564-4c9c-abc4-aec236de0799': { province: 'western_cape', note: 'classified primary Western Cape from an author affiliation ("Stellenbosch University academic") in the lead; the decaying sites are in the Eastern Cape and Gauteng' },
  '2b6c0163-70f2-4f5a-b4b7-0147bb139af6': { province: 'western_cape', note: 'Kouga Municipality (Eastern Cape) tagged western_cape only, from "Cape Town" ~2,350 characters in; the gazetteer carries no Eastern Cape municipality names' },
  '741fe305-6902-41f9-a3c4-ebfd0789057f': { province: 'western_cape', note: 'uMhlathuze (KwaZulu-Natal) councillor story tagged western_cape from a related-links list' },
  '30d4bde2': { province: 'western_cape', note: 'Johannesburg mayoralty podcast tagged western_cape from a past-role mention ("Cape Town mayor 2006-2009"); lead correctly incidental' },
};

export type Case = {
  id: string;
  kind: 'synthetic' | 'frozen_fixture' | 'snapshot' | 'constructed';
  description: string;
  question: string;
  /** For a follow-up, the previous user question; used by rerank query K2. */
  previousUserQuestion?: string;
  rerankQuery: 'message' | 'with_previous';
  instantUtc: string;
  corpus: () => SynthArticle[];
  /** Label by id or id prefix. Unlisted candidates are unlabelled. */
  designated: Record<string, Label>;
  /** A live run is refused until every candidate in this case's pool is labelled. */
  requiresFullLabels: boolean;
  /** Pre-registered: ids that Cohere must bring to a passage where D1 does not. */
  requiredImprovement: string[];
  /** Pre-registered: ids that already have a passage under D1 and must keep it. */
  mustKeepPassage: string[];
};

const Q3 = 'What local government issues are being reported in the Western Cape today?';
const Q1 = 'How many applications did the Gauteng Education Department receive for 2027 '
  + 'Grade 1 and Grade 8 places, how many parents did they come from, and how many '
  + 'individual pupils do they represent?';
const Q2 = "Which publication reported that, what is the article's headline, and when was it published?";

type Row = Record<string, unknown> & { id: string; published_at: string | null; created_at?: string | null };
const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;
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

// --- synthetic, mirrored from __tests__/agent-municipal-ranking.test.ts ------
const SYN_NOW = Date.parse('2026-06-01T12:00:00Z');
const synRow = (id: string, title: string, content: string, provinces: string[], hours: number): SynthArticle => ({
  id, ev: id, title, content, summary: null, source_name: 'Test Wire', platform: 'rss',
  published_at: new Date(SYN_NOW - hours * 3_600_000).toISOString(),
  created_at: new Date(SYN_NOW - hours * 3_600_000).toISOString(),
  url: `https://example.test/${id}`, province_tags: provinces, entity_mentions: [],
} as SynthArticle);
const geographyOnly = (province: string, code: string, n: number) => Array.from({ length: n }, (_, i) => synRow(
  `other-${i}`, `${province} blood donation appeal ${i}`,
  `${province} residents were urged to donate blood. ${'The service needs more donors. '.repeat(30)}`, [code], i / 10));
const council = (city: string, code: string, hours = 8) => synRow('council', `${city} land approved for housing`,
  `${city} council approved a housing plan. The mayoral committee published the decision. ${'Residents can inspect the plan. '.repeat(25)}`, [code], hours);
const syntheticLabels = (n: number): Record<string, Label> => ({
  council: 'municipal_in_province',
  ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`other-${i}`, 'geography_only' as Label])),
});

// --- frozen production data ---------------------------------------------------
type Snapshot = { taken_at_utc: string; rows: Row[] };
const WC = () => readJson<Snapshot>(resolve(PACKAGE, 'frozen/wc-2026-09-11.json'));
const GAUTENG = () => readJson<Snapshot>(resolve(PACKAGE, 'frozen/gauteng-2026-09-11.json'));
const Q3R1 = () => readJson<Row[]>(resolve(REPO, '__tests__/fixtures/q3r1-candidates.json'));
type Q1Row = { id: string; title: string; source: string; published_at: string; url: string; content: string };
const Q1ROWS = () => readJson<Q1Row[]>(resolve(REPO, '__tests__/fixtures/q1-articles.json'));
const q1Synth = (r: Q1Row, publishedAt: string): SynthArticle => ({
  id: r.id, ev: r.source, title: r.title, content: r.content, summary: null, source_name: r.source, platform: 'rss',
  published_at: publishedAt, created_at: publishedAt, url: r.url, issue_categories: [], dominant_themes: [],
  entity_mentions: [], province_tags: ['gauteng'],
} as SynthArticle);

const Q3R4_DESIGNATED: Record<string, Label> = {
  'b73b80a2-52e0-4dc9-a482-a970ba1ab0be': 'municipal_in_province',   // T1 housing decision
  'a63e2634-55ec-455f-b8a1-0c424b88ef66': 'municipal_in_province',   // T2 Garden Route campaign
  '8a59146b-cf6e-47f8-b269-abf359be3e10': 'headline_only',           // H1 470 toilets, 77-char body
  'f4b4cad5-b564-4c9c-abc4-aec236de0799': 'wrong_province_content',  // G1 monuments
  '2b6c0163-70f2-4f5a-b4b7-0147bb139af6': 'municipal_other_province',// L1 Kouga
  '2e48ec82-4ab8-4c2f-ae59-0d0afe37b5d7': 'municipal_in_province',   // A2R3 Beaufort West
  '741fe305-6902-41f9-a3c4-ebfd0789057f': 'municipal_other_province',// A3R3 uMhlathuze
};
const Q1_DESIGNATED: Record<string, Label> = {
  '8f89a5b2-7c83-4de6-adc3-c3920cbfe3e8': 'q1_figures',   // The Citizen: all three figures
  '37ad03f3-9be8-4c39-8195-4b3083995e19': 'q1_figures',   // eNCA: all three figures
  'dccc1d36-06c8-44d0-8196-b4a70e1863f1': 'other',        // SABC: documents deadline
};

/** Q1 rows placed inside the Gauteng snapshot window. CONSTRUCTED: publication
 *  times are shifted by a constant; titles, bodies and URLs are untouched. */
function q1WithGautengDistractors(): SynthArticle[] {
  const g = GAUTENG();
  const at = Date.parse(g.taken_at_utc);
  const q1 = Q1ROWS().map((r, i) => q1Synth(r, new Date(at - (6 + i) * 3_600_000).toISOString()));
  return [...g.rows.map(toSynth), ...q1];
}

export const CASES: Case[] = [
  ...(['Western Cape', 'Gauteng', 'KwaZulu-Natal'] as const).map((province, i): Case => {
    const [city, code] = [['Cape Town', 'western_cape'], ['Pretoria', 'gauteng'], ['Durban', 'kwazulu_natal']][i]!;
    return {
      id: `S${i + 1}-synthetic-${code}`, kind: 'synthetic',
      description: `twelve geography-only appeals and one council decision (${province})`,
      question: `What local government issues are being reported in ${province} today?`, rerankQuery: 'message',
      instantUtc: new Date(SYN_NOW).toISOString(),
      corpus: () => [...geographyOnly(province, code!, 12), council(city!, code!)],
      designated: syntheticLabels(12), requiresFullLabels: true, requiredImprovement: [], mustKeepPassage: ['council'],
    };
  }),
  {
    id: 'S4-synthetic-wrong-province', kind: 'synthetic',
    description: 'a KwaZulu-Natal councillor story tagged western_cape by a passing mention',
    question: Q3, rerankQuery: 'message', instantUtc: new Date(SYN_NOW).toISOString(),
    corpus: () => [...geographyOnly('Western Cape', 'western_cape', 12), council('Cape Town', 'western_cape'),
      synRow('elsewhere', 'uMhlathuze ward councillor briefs residents',
        `A KwaZulu-Natal ward councillor told the municipal council about sewer failures. ${'Residents raised service delivery complaints. '.repeat(20)} Related: a Cape Town ward story.`,
        ['kwazulu_natal', 'western_cape'], 1)],
    designated: { ...syntheticLabels(12), elsewhere: 'municipal_other_province' },
    requiresFullLabels: true, requiredImprovement: [], mustKeepPassage: ['council'],
  },
  {
    id: 'S5-synthetic-beyond-cap', kind: 'synthetic',
    description: 'a council decision behind fifty-five newer geography-only rows',
    question: Q3, rerankQuery: 'message', instantUtc: new Date(SYN_NOW).toISOString(),
    corpus: () => [...geographyOnly('Western Cape', 'western_cape', 55), council('Cape Town', 'western_cape', 20)],
    designated: syntheticLabels(55), requiresFullLabels: true, requiredImprovement: [], mustKeepPassage: ['council'],
  },
  {
    id: 'R1-q3r1-frozen', kind: 'frozen_fixture',
    description: 'Q3-R1 eligible set, 62 rows, 2026-09-09 — the sanitation target the deterministic fix still fails',
    question: Q3, rerankQuery: 'message', instantUtc: '2026-09-09T05:48:24.106Z',
    corpus: () => Q3R1().map(toSynth),
    designated: { '198505ac': 'municipal_in_province', '30d4bde2': 'municipal_other_province', b91a1c8a: 'other' },
    requiresFullLabels: false, requiredImprovement: ['198505ac'], mustKeepPassage: [],
  },
  ...([['R2a', '2026-09-11T07:30:00Z'], ['R2b', '2026-09-11T09:45:00Z'], ['R2c', '2026-09-11T12:00:00Z']] as const).map(([tag, at]): Case => ({
    id: `${tag}-wc-snapshot-${at.slice(11, 16).replace(':', '')}`, kind: 'snapshot',
    description: `Western Cape eligible set captured 2026-09-11 05:03 UTC, evaluated at ${at}`,
    question: Q3, rerankQuery: 'message', instantUtc: at,
    corpus: () => WC().rows.map(toSynth),
    designated: Q3R4_DESIGNATED, requiresFullLabels: false, requiredImprovement: [],
    // D1 delivers T1 and T2 while they are in the window; T1 leaves at 10:30:17 UTC.
    mustKeepPassage: at < '2026-09-11T10:30:17Z' ? ['b73b80a2-52e0-4dc9-a482-a970ba1ab0be', 'a63e2634-55ec-455f-b8a1-0c424b88ef66'] : ['a63e2634-55ec-455f-b8a1-0c424b88ef66'],
  })),
  {
    id: 'G1-gauteng-snapshot', kind: 'snapshot',
    description: 'Gauteng eligible set, 126 rows, captured 2026-09-11 05:41 UTC',
    question: 'What local government issues are being reported in Gauteng today?', rerankQuery: 'message',
    instantUtc: new Date(Date.parse('2026-09-11T05:41:15.817Z') + 60_000).toISOString(),
    corpus: () => GAUTENG().rows.map(toSynth),
    designated: {}, requiresFullLabels: true, requiredImprovement: [], mustKeepPassage: [],
  },
  {
    id: 'H1-broad-western-cape', kind: 'snapshot',
    description: 'broad provincial question with no local-government intent, on the Western Cape snapshot',
    question: 'What is happening in the Western Cape today?', rerankQuery: 'message', instantUtc: '2026-09-11T07:30:00Z',
    corpus: () => WC().rows.map(toSynth),
    designated: Q3R4_DESIGNATED, requiresFullLabels: false, requiredImprovement: [], mustKeepPassage: [],
  },
  {
    id: 'N1-no-province', kind: 'snapshot',
    description: 'question naming no province, over the Gauteng snapshot rows (ranking behaviour, not national retrieval fidelity)',
    question: 'What water supply disruptions are being reported today?', rerankQuery: 'message',
    instantUtc: new Date(Date.parse('2026-09-11T05:41:15.817Z') + 60_000).toISOString(),
    corpus: () => GAUTENG().rows.map(toSynth),
    designated: {}, requiresFullLabels: false, requiredImprovement: [], mustKeepPassage: [],
  },
  {
    id: 'J1-q1-fixture', kind: 'frozen_fixture',
    description: 'Q1 with its three frozen articles',
    question: Q1, rerankQuery: 'message', instantUtc: '2026-09-08T22:52:00.000Z',
    corpus: () => Q1ROWS().map((r) => q1Synth(r, r.published_at)),
    designated: Q1_DESIGNATED, requiresFullLabels: true, requiredImprovement: [],
    mustKeepPassage: ['8f89a5b2-7c83-4de6-adc3-c3920cbfe3e8', '37ad03f3-9be8-4c39-8195-4b3083995e19'],
  },
  {
    id: 'J2-q1-with-distractors', kind: 'constructed',
    description: 'CONSTRUCTED: Q1 articles time-shifted into the Gauteng snapshot window among 126 real distractors',
    question: Q1, rerankQuery: 'message',
    instantUtc: new Date(Date.parse('2026-09-11T05:41:15.817Z') + 60_000).toISOString(),
    corpus: q1WithGautengDistractors,
    designated: Q1_DESIGNATED, requiresFullLabels: false, requiredImprovement: [],
    mustKeepPassage: ['8f89a5b2-7c83-4de6-adc3-c3920cbfe3e8', '37ad03f3-9be8-4c39-8195-4b3083995e19'],
  },
  ...(['message', 'with_previous'] as const).map((variant, i): Case => ({
    id: `K${i + 1}-q2-${variant}`, kind: 'constructed',
    description: `Q2 follow-up over J2's corpus; rerank query = ${variant === 'message' ? 'message only' : 'previous question + message'}. REPORT ONLY: follow-up retrieval uses the current message alone, so neither D0 nor D1 brings Q1's articles into this request — a Q2 answer rests on session history, which ranking does not touch. History assembly and live conversational correctness are NOT measured here`,
    question: Q2, previousUserQuestion: Q1, rerankQuery: variant,
    instantUtc: new Date(Date.parse('2026-09-11T05:41:15.817Z') + 60_000).toISOString(),
    corpus: q1WithGautengDistractors,
    designated: Q1_DESIGNATED, requiresFullLabels: false, requiredImprovement: [],
    mustKeepPassage: [],
  })),
];

/** Resolves a designated label for an id, allowing an 8-character prefix key. */
export function labelFor(c: Case, id: string): Label | null {
  if (c.designated[id]) return c.designated[id]!;
  const prefix = Object.keys(c.designated).find((k) => k.length < 36 && id.startsWith(k));
  return prefix ? c.designated[prefix]! : null;
}

export const matchesId = (id: string, key: string): boolean => id === key || (key.length < 36 && id.startsWith(key));
