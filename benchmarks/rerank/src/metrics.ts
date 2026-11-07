import { buildSystemPrompt } from '@/lib/ai/agent-prompt';
import { tagProvinces } from '@/lib/geo/tagger';
import type { AgentContext } from '@/types';
import { KNOWN_GEO_MISTAKES, labelFor, matchesId, type Case, type Label } from './cases';
import { exists, fileSha, pathIn, readJson } from './io';
import type { FrozenPool } from './pools';

type LabelFile = { frozen_pool_sha256: string; labels: Array<{ id: string; label: string | null }> };

/**
 * The labels a measurement counts by, for the ORIGINAL protocol only: the
 * pre-registered label file for the case, bound to its frozen pool, merged with
 * the designated labels in cases.ts. Measurement previously read only the
 * designated labels, so a completed label file (G1: 57 of 57) reached the gate
 * but never the counts, and every G1 passage was scored as unlabelled. A
 * disagreement between the two sources, or a label file made against a
 * different pool, refuses rather than silently picking one.
 *
 * Proposed labels (extension v1, prospective v1) are never read here; the
 * prospective protocol annotates measurements separately.
 */
export function labelIndex(c: Case): (id: string) => Label | null {
  const path = pathIn('labels', `${c.id}.json`);
  const fromFile = new Map<string, Label>();
  if (exists(path)) {
    const file = readJson<LabelFile>(path);
    const poolPath = pathIn('frozen/pools', `${c.id}.json`);
    if (exists(poolPath) && file.frozen_pool_sha256 !== fileSha(poolPath)) {
      throw new Error(`LABELS_STALE: ${c.id} label file was made against a different frozen pool`);
    }
    for (const row of file.labels) if (row.label) fromFile.set(row.id, row.label as Label);
  }
  return (id: string) => {
    const designated = labelFor(c, id);
    const filed = fromFile.get(id) ?? null;
    if (designated && filed && designated !== filed) {
      throw new Error(`LABEL_CONFLICT: ${c.id} ${id} is ${designated} in cases.ts but ${filed} in its label file`);
    }
    return designated ?? filed;
  };
}

export const EXTRA_INPUT_CHARS = 2_000;

export function assemble(context: AgentContext): string {
  return buildSystemPrompt(context, [], 'query', EXTRA_INPUT_CHARS);
}

/**
 * How a record stands in the request. Distinct from ItemState, which is what
 * the protocols decide on: a record can be IN the request as an identifier or
 * as a citation without carrying a passage, and both are 'without_passage'.
 *
 *   passage     an excerpt line rendered under the record
 *   citation    headline, source, date and URL, no passage
 *   identifier  source, date and record_id only: the evidence builder withholds
 *               the headline and URL of a record with no passage unless the
 *               request asks which sources were retrieved
 */
export type Presence = 'passage' | 'citation' | 'identifier';

type Line = { url: string; title: string; source: string; date: string; recordId: string | null; passageChars: number | null; presence: Presence };

function section(prompt: string, heading: RegExp): string[] {
  const m = heading.exec(prompt);
  if (!m) return [];
  const rest = prompt.slice(m.index + m[0].length);
  const end = rest.search(/\n\n[A-Z][A-Z0-9 &/_()-]{3,70}[(:]/);
  return (end === -1 ? rest : rest.slice(0, end)).split('\n');
}

function evidenceLines(lines: string[]): Line[] {
  const out: Line[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i]!.startsWith('- title:')) continue;
    // Any trailing bracketed marker — [truncated], [feed teaser: …] — sits
    // outside the quoted passage and is not part of its length.
    const ex = /^ {2}excerpt: "([\s\S]*?)"(?: \[[^\]]+\])?$/.exec(lines[i + 1] ?? '');
    const field = (k: string) => (new RegExp(`${k}: ([^;]+)`).exec(lines[i]!) ?? [])[1] ?? '';
    const recordId = (/record_id: ([^;\s]+)/.exec(lines[i]!) ?? [])[1] ?? null;
    const withheld = lines[i]!.startsWith('- title: withheld (');
    const passageChars = ex ? ex[1]!.length : null;
    out.push({
      url: withheld ? '' : ((/url: (\S+)/.exec(lines[i]!) ?? [])[1] ?? ''),
      title: withheld ? '' : ((/^- title: "([^"]*)"/.exec(lines[i]!) ?? [])[1] ?? ''),
      source: field('source_name'), date: field('date'), recordId,
      passageChars,
      presence: passageChars !== null ? 'passage' : withheld ? 'identifier' : 'citation',
    });
  }
  return out;
}

export type ItemState = 'passage' | 'without_passage' | 'not_in_request' | 'not_in_pool';

export type Measurement = {
  prompt_estimated_tokens: number;
  prompt_size_note: 'characters/4 estimate of the system prompt, not a billed or tokenizer count';
  rendered: Array<{ id: string; tier: string; geo_focus: string; state: ItemState; presence: Presence; passage_chars: number | null; label: Label | null; provenance: { title: string; source: string; date: string; url: string; record_id: string | null } }>;
  counts: Record<Label | 'unlabelled' | 'passages', number>;
  designated: Record<string, ItemState>;
  required_improvement: Record<string, ItemState>;
  must_keep_passage: Record<string, ItemState>;
  known_geo_mistakes: Array<{ id: string; note: string; tier: string | null; state: ItemState }>;
  label_coverage: { labelled: number; pool: number };
};

export function measure(c: Case, pool: FrozenPool, context: AgentContext, prompt: string): Measurement {
  const labelOf = labelIndex(c);
  for (const x of pool.candidates) labelOf(x.id);   // surface any conflict before counting
  const current = evidenceLines(section(prompt, /^CURRENT ARTICLES[^\n]*:\n/m));
  const without = evidenceLines(section(prompt, /^RETRIEVED WITHOUT PASSAGE[^\n]*:\n/m));
  // A record is recognised by its stable id where the line carries one (an
  // identifier line), and by URL otherwise. Matching by URL alone read every
  // withheld record as absent from the request, which is not what happened.
  const byUrl = new Map(pool.candidates.map((x) => [x.url, x.id]));
  const knownIds = new Set(pool.candidates.map((x) => x.id));
  const entryById = new Map(context.top_articles.map((a) => [a.id!, a]));

  const rendered = [...current.map((l) => ({ l, inWithout: false })), ...without.map((l) => ({ l, inWithout: true }))]
    .map(({ l, inWithout }) => {
      const id = (l.recordId && knownIds.has(l.recordId) ? l.recordId : null)
        ?? byUrl.get(l.url)
        ?? `unmatched:${l.recordId ?? l.url}`;
      const entry = entryById.get(id);
      const state: ItemState = !inWithout && l.passageChars !== null ? 'passage' : 'without_passage';
      return {
        id, tier: entry?.evidence_tier ?? 'unknown', geo_focus: entry?.geo_focus ?? 'unknown', state, presence: l.presence,
        passage_chars: state === 'passage' ? l.passageChars : null, label: labelOf(id),
        provenance: { title: l.title, source: l.source, date: l.date, url: l.url, record_id: l.recordId },
      };
    });

  const stateOf = (key: string): ItemState => {
    const hit = rendered.find((r) => matchesId(r.id, key));
    if (hit) return hit.state;
    return pool.candidates.some((x) => matchesId(x.id, key)) ? 'not_in_request' : 'not_in_pool';
  };

  const counts = { passages: 0, unlabelled: 0, municipal_in_province: 0, municipal_other_province: 0, wrong_province_content: 0, geography_only: 0, headline_only: 0, q1_figures: 0, other: 0 } as Measurement['counts'];
  for (const r of rendered.filter((x) => x.state === 'passage')) {
    counts.passages += 1;
    counts[r.label ?? 'unlabelled'] += 1;
  }

  return {
    prompt_estimated_tokens: Math.ceil(prompt.length / 4),
    prompt_size_note: 'characters/4 estimate of the system prompt, not a billed or tokenizer count',
    rendered,
    counts,
    designated: Object.fromEntries(Object.keys(c.designated).map((k) => [k, stateOf(k)])),
    required_improvement: Object.fromEntries(c.requiredImprovement.map((k) => [k, stateOf(k)])),
    must_keep_passage: Object.fromEntries(c.mustKeepPassage.map((k) => [k, stateOf(k)])),
    known_geo_mistakes: Object.entries(KNOWN_GEO_MISTAKES)
      .filter(([k, m]) => tagProvinces(c.question).includes(m.province) && pool.candidates.some((x) => matchesId(x.id, k)))
      .map(([k, m]) => ({ id: k, note: m.note, tier: rendered.find((r) => matchesId(r.id, k))?.tier ?? null, state: stateOf(k) })),
    label_coverage: { labelled: pool.candidates.filter((x) => labelOf(x.id)).length, pool: pool.candidates.length },
  };
}

/** Percentiles over a handful of runs. Descriptive only: five samples do not
 *  estimate a production tail, and the result is labelled accordingly. */
export function describeLatency(samplesMs: number[]) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const pick = (p: number) => sorted.length === 0 ? null : sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]!;
  return {
    scope: 'local_machine_to_us-east-1' as const,
    status: 'descriptive_only' as const,
    n: sorted.length,
    min_ms: sorted[0] ?? null,
    p50_ms: pick(0.5),
    p95_ms: pick(0.95),
    max_ms: sorted[sorted.length - 1] ?? null,
    note: 'Measured from the benchmark machine, not from iad1. Not evidence about production latency.',
  };
}
