import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';
import { parseStoredObservation, type EntityEvidenceCitation } from './connections';
import { currentObservations } from './current-corpus-evidence';
import { observationRecordId } from './current-observation';
import { sha256, stableJson, type VerifiedProfile } from './discovery';
import { allocateTenureMention, verifyTenureEvidence, tenureEvidenceEnabled, type TenureEvidence } from './tenure-evidence';
import type { DiscoveryObservation } from './observations';

/** A bounded preview of staged observations, revalidated against the current source and official period. */
export async function loadTenurePassages(db: SupabaseClient, profile: VerifiedProfile, tenures: TenureEvidence[],
  limit: number, now: number, signal?: AbortSignal): Promise<EntityEvidenceCitation[]> {
  if (!tenureEvidenceEnabled() || !profile.existingEntityId || !tenures.length) return [];
  if (!Number.isInteger(limit) || limit < 1 || limit > 50 || tenures.length > 5) throw new Error('INVALID_TENURE_PASSAGE_REQUEST');
  const verified = tenures.map(tenure => verifyTenureEvidence(tenure, now));
  if (verified.some(tenure => tenure.identityKey !== profile.identityKey || tenure.name !== profile.name)) return [];
  const starts = verified.flatMap(tenure => tenure.intervals.map(interval => interval.startDate));
  const ends = verified.flatMap(tenure => tenure.intervals.map(interval => interval.endDate));
  if (!starts.length) return [];
  const fullName = normalizeEntityName(profile.name);
  // The surface scanner can retain an adjacent title as part of its candidate span.
  // These exact indexed forms find that source span; only the complete verified name is allocated.
  const forms = new Set([fullName]);
  for (const title of ['mr', 'ms', 'mrs', 'dr']) forms.add(title + ' ' + fullName);
  for (const interval of verified.flatMap(tenure => tenure.intervals)) {
    const role = normalizeEntityName(interval.position);
    for (const prefix of [role, 'the ' + role]) {
      forms.add(prefix + ' ' + fullName);
      for (const title of ['mr', 'ms', 'mrs', 'dr']) forms.add(prefix + ' ' + title + ' ' + fullName);
    }
    forms.add(fullName + ' ' + role);
  }
  signal?.throwIfAborted();
  let request = db.from('entity_discovery_observations').select('payload')
    .in('normalized_name', [...forms])
    .gte('payload->>publishedAt', starts.sort()[0]).lte('payload->>publishedAt', ends.sort().at(-1)!)
    .order('id', { ascending: true }).limit(25);
  if (signal) request = request.abortSignal(signal);
  const { data, error } = await request;
  signal?.throwIfAborted();
  if (error) throw new Error('TENURE_OBSERVATION_READ_FAILED', { cause: error });
  const rows = z.array(z.object({ payload: z.unknown() })).max(25).parse(data ?? []);
  const observations: DiscoveryObservation[] = rows.flatMap(row => {
    try { return [parseStoredObservation(row.payload)]; } catch { return []; }
  }).filter(row => forms.has(row.normalizedName) && row.text.length <= 2000);
  const current = await currentObservations(db, observations, signal);
  signal?.throwIfAborted();
  const citations = new Map<string, EntityEvidenceCitation>();
  for (const observation of observations) {
    if (!current.has(observation.id) || !observation.sourceUrl || !observation.publishedAt
      || !['document', 'news', 'parliament'].includes(observation.sourceClass)) continue;
    const span = exactNameSpan(observation, profile.name);
    if (!span) continue;
    const mention = { text: observation.text, contentSha256: observation.contentSha256,
      name: span,
      context: { start: 0, end: Array.from(observation.text).length }, publishedAt: observation.publishedAt };
    const decisions = verified.map(tenure => allocateTenureMention(profile, tenure, mention, now))
      .filter(decision => decision.state === 'allocated');
    if (!decisions.length || new Set(decisions.map(decision => decision.period?.startDate + ':' + decision.period?.endDate)).size !== 1) continue;
    const decision = decisions[0]; const period = decision.period!;
    const connectionId = sha256(stableJson([observation.id, profile.identityKey, period.intervalId]));
    citations.set(connectionId, { connectionId, identityKey: profile.identityKey, sourceId: observationRecordId(observation)!,
      name: observation.name, sourceUrl: observation.sourceUrl, sourceClass: observation.sourceClass,
      publishedAt: observation.publishedAt, pageStart: observation.pageStart, pageEnd: observation.pageEnd,
      contextText: observation.text, mentionSpan: mention.name, allocationReason: decision.reason, tenurePeriod: period });
    if (citations.size === limit) break;
  }
  return [...citations.values()];
}

function exactNameSpan(observation: DiscoveryObservation, name: string) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matches = [...observation.name.matchAll(new RegExp('(?<![\\p{L}\\p{N}])' + escaped + '(?![\\p{L}\\p{N}])', 'giu'))];
  if (matches.length !== 1) return null;
  const match = matches[0];
  const start = observation.start + Array.from(observation.name.slice(0, match.index)).length;
  return { start, end: start + Array.from(match[0]).length, text: match[0] };
}
