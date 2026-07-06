import { NextRequest, NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getCurrentClientOrThrow, handleAuthError, type CurrentClient } from '@/lib/auth/get-client';
import { createServiceClient } from '@/lib/supabase/server';

// Cache the computed suggestions for 15 minutes (route segment config).
export const revalidate = 900;

// Static fallback — used verbatim whenever any live query fails. Never remove.
const GENERIC_SUGGESTIONS = [
  'Give me my morning intelligence brief',
  'Which entities have the highest risk score today?',
  'What are the top political stories in the latest OpenPulse feed?',
  'What narrative shifts occurred in the last 7 days?',
  'Which alerts fired in the last 24 hours?',
  'What should I watch in KwaZulu-Natal politics over the next 24 hours?',
  'How has coalition politics shifted this week?',
  'Which parties are gaining ground ahead of LGE 2026?',
  'Which entities are showing unusual media momentum today?',
  'What are the strongest narratives in the current OpenPulse feed?',
  'Which provinces show the most political volatility right now?',
  'What is the biggest watchpoint for the next 24 hours?',
];

// Static province prompts, rotated by the shuffle so they vary between windows.
const PROVINCE_SUGGESTIONS = [
  'What is the political situation in the Eastern Cape?',
  'What are the latest developments in KwaZulu-Natal?',
  'Tell me about political sentiment in Gauteng',
];

// Standing prompts — always seeded into the final set.
const STANDING_SUGGESTIONS = [
  'Give me a morning intelligence brief',
  'Which parties are gaining momentum this week?',
];

// Varied entity templates so the entity suggestions are not all "narrative" questions.
const ENTITY_TEMPLATES: Array<(name: string) => string> = [
  (name) => `What is the latest intelligence on ${name}?`,
  (name) => `How has ${name}'s sentiment shifted in the last 7 days?`,
  (name) => `What narratives are building around ${name}?`,
];

function entityFocusedQueries(name: string): string[] {
  return [
    `What is the current OpenPulse read on ${name}?`,
    `Which recent articles are driving risk around ${name}?`,
    `What narrative shifts mention ${name} in the last 7 days?`,
    `Which alerts involving ${name} fired in the last 24 hours?`,
    `How is ${name} positioned ahead of LGE 2026?`,
    `What should I watch around ${name} over the next 24 hours?`,
    `Which sources are shaping coverage of ${name}?`,
    `What are the latest developments involving ${name}?`,
  ];
}

function dedupePad(list: string[], target: number): string[] {
  return [...new Set(list)].slice(0, target);
}

function fallback(): string[] {
  return dedupePad(GENERIC_SUGGESTIONS, 20);
}

// Deterministic PRNG (mulberry32) seeded by the 15-minute cache window, so the
// shuffle is stable within a window and rotates each revalidation. Avoids
// Math.random and keeps the output aligned with `revalidate`.
function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(items: T[], rng: () => number): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

type SnapshotRow = { entity_id: string | null; article_count: number | null };
type NarrativeRow = { entity_id: string | null; narrative_tag: string | null; shift_type: string | null };
type AlertRow = { entity_id: string | null; title: string | null; alert_name: string | null };

// Build 8 dynamic suggestions from live data. Returns null if any query fails,
// signalling the caller to serve the static fallback instead.
async function buildDynamicSuggestions(
  supabase: SupabaseClient,
  clientId: string
): Promise<string[] | null> {
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);

  const [snapshotRes, narrativeRes, alertRes] = await Promise.all([
    supabase
      .from('entity_daily_snapshots')
      .select('entity_id, article_count')
      .gte('snapshot_date', sevenDaysAgo)
      .limit(500),
    supabase
      .from('narrative_shifts')
      .select('entity_id, narrative_tag, shift_type')
      .eq('is_active', true)
      .order('detected_at', { ascending: false })
      .limit(2),
    supabase
      .from('alerts')
      .select('entity_id, title, alert_name')
      .eq('client_id', clientId)
      .order('created_at', { ascending: false })
      .limit(1),
  ]);

  if (snapshotRes.error || narrativeRes.error || alertRes.error) return null;

  const snapshots = (snapshotRes.data ?? []) as SnapshotRow[];
  const narratives = (narrativeRes.data ?? []) as NarrativeRow[];
  const alertRow = ((alertRes.data ?? []) as AlertRow[])[0] ?? null;

  // Top entities by summed article_count over the 7-day window (mention proxy).
  const totals = new Map<string, number>();
  for (const row of snapshots) {
    if (!row.entity_id) continue;
    totals.set(row.entity_id, (totals.get(row.entity_id) ?? 0) + (row.article_count ?? 0));
  }
  const topEntityIds = [...totals.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([id]) => id);

  // Resolve names for every entity referenced by the suggestions.
  const neededIds = [...new Set([
    ...topEntityIds,
    ...narratives.map((n) => n.entity_id).filter((id): id is string => Boolean(id)),
    ...(alertRow?.entity_id ? [alertRow.entity_id] : []),
  ])];

  const nameById = new Map<string, string>();
  if (neededIds.length > 0) {
    const { data: entityRows, error: entityErr } = await supabase
      .from('entities')
      .select('id, name')
      .in('id', neededIds);
    if (entityErr) return null;
    for (const row of (entityRows ?? []) as Array<{ id: string; name: string | null }>) {
      if (row.name) nameById.set(row.id, row.name);
    }
  }

  const dynamic: string[] = [];

  // Entity suggestions — one varied template per top entity.
  topEntityIds.forEach((id, index) => {
    const name = nameById.get(id);
    if (name) dynamic.push(ENTITY_TEMPLATES[index % ENTITY_TEMPLATES.length](name));
  });

  // Narrative suggestions — alternate the two templates across active shifts.
  narratives.forEach((row, index) => {
    const description = row.narrative_tag ?? row.shift_type;
    const name = row.entity_id ? nameById.get(row.entity_id) : undefined;
    if (index !== 0 && name) {
      dynamic.push(`What is driving the recent shift in ${name} coverage?`);
    } else if (description) {
      dynamic.push(`Explain the ${description} narrative shift`);
    }
  });

  // Alert suggestion (client-scoped most recent alert).
  if (alertRow) {
    const name = alertRow.entity_id ? nameById.get(alertRow.entity_id) : undefined;
    if (name) dynamic.push(`Explain the ${name} alert that fired recently`);
    else if (alertRow.title) dynamic.push(`What triggered the recent ${alertRow.title} alert?`);
  }

  // Province context.
  dynamic.push(...PROVINCE_SUGGESTIONS);

  const rng = makeRng(Math.floor(Date.now() / (15 * 60 * 1000)));

  // Reserve slots for standing prompts, fill the rest from shuffled dynamic ones.
  const shuffledDynamic = shuffle([...new Set(dynamic)], rng);
  const selected = [...new Set([
    ...STANDING_SUGGESTIONS,
    ...shuffledDynamic.slice(0, 6),
  ])];

  // Pad from the generic list if live data was too thin to reach 8.
  for (const generic of GENERIC_SUGGESTIONS) {
    if (selected.length >= 8) break;
    if (!selected.includes(generic)) selected.push(generic);
  }

  return shuffle(selected, rng).slice(0, 8);
}

export async function GET(request: NextRequest) {
  let client: CurrentClient;
  try {
    client = await getCurrentClientOrThrow();
  } catch (err) {
    return handleAuthError(err);
  }

  try {
    const { searchParams } = new URL(request.url);
    const entityId = searchParams.get('entityId');

    const supabase = createServiceClient();

    // Entity-focused mode — 8 entity queries + 12 generic
    if (entityId) {
      const { data: entity } = await supabase
        .from('entities')
        .select('name')
        .eq('id', entityId)
        .single();

      if (entity?.name) {
        const combined = [
          ...entityFocusedQueries(entity.name),
          ...GENERIC_SUGGESTIONS,
        ];
        return NextResponse.json(dedupePad(combined, 20));
      }
    }

    // Default mode — dynamic suggestions built from live data.
    const dynamic = await buildDynamicSuggestions(supabase, client.id);
    return NextResponse.json(dynamic ?? fallback());
  } catch (err) {
    console.error('Suggestions error:', err);
    return NextResponse.json(fallback());
  }
}
