import { z } from 'zod';
import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';
import { corpusSourceFor, observeCorpusSource } from './corpus-discovery';
import { sha256, stableJson } from './discovery';
import type { DiscoveryObservation } from './observations';
import { createObservation, observationInputSchema } from './observations';

const canonicalSchema = z.object({ id: z.uuid(), name: z.string().min(1).max(256), type: z.string(),
  aliases: z.array(z.string().max(256)).nullable().optional() }).passthrough();
const inputSchema = z.object({ exported_at: z.string(), canonical_entities: z.array(canonicalSchema).max(10000),
  articles: z.array(z.object({ id: z.uuid(), url: z.string().nullable(), title: z.string().nullable(), content: z.string().nullable(),
    published_at: z.string().nullable(), platform: z.literal('rss') }).passthrough()).max(10000),
}).strict();

export interface PersonDiscoveryCandidate {
  candidateId: string; name: string; observedForms: string[]; distinctArticles: number; distinctPublishers: number;
  latestPublishedAt: string | null;
  existingMatches: Array<{ id: string; name: string; type: string; matchedForm: string }>;
  observations: DiscoveryObservation[];
  state: 'unresolved'; clientVisible: false; identityEstablished: false;
}

// eslint-disable-next-line sonarjs/regex-complexity -- vocabulary alternations over short, bounded inputs (names, 100-character windows)
const titles = /^(?:(?:The\s+)?(?:(?:Acting|Deputy|Former)\s+)?(?:President|Minister|Commissioner|Lieutenant[ -]General|Lt[ -]Gen|Major[ -]General|General|Brigadier|Mayor|Premier|Advocate|Professor|Prof|Doctor|Dr|Mr|Mrs|Ms|Councillor|Cllr|Judge|Justice|Captain|Sergeant|Activist|Businessperson|Businessman|Businesswoman|Lawyer|Journalist|Spokesperson)\.?\s+)+/iu;
// eslint-disable-next-line sonarjs/regex-complexity -- vocabulary alternations over short, bounded inputs (names, 100-character windows)
const personPrefix = /(?:\b(?:activist|organiser|organizer|leader|spokesperson|spokesman|spokeswoman|chairperson|secretary|businessman|businesswoman|businessperson|lawyer|advocate|journalist|witness|accused|suspect|singer|author|professor|president|minister|commissioner|mayor|premier|judge|justice|Mr|Ms|Dr)\.?\s+)$/iu;
// eslint-disable-next-line sonarjs/regex-complexity, sonarjs/super-linear-regex -- vocabulary alternations over short, bounded inputs (names, 100-character windows)
const personSuffix = /^\s*(?:,?\s+(?:said|says|told|added|testified|appeared|explained|argued|announced|responded|denied|alleged|reported|warned|called|asked|wrote|spoke)\b|,\s*(?:a|an|the)\s+(?:activist|leader|lawyer|journalist|witness|businessperson)\b)/iu;
// eslint-disable-next-line sonarjs/regex-complexity -- vocabulary alternations over short, bounded inputs (names, 100-character windows)
const organisationSuffix = /\b(?:Alliance|Association|Authority|Bank|Centre|Center|Commission|Committee|Congress|Council|Court|Department|Directorate|Federation|Foundation|Government|Institute|Institution|League|Ministry|Movement|Municipality|Organisation|Organization|Party|Police|Province|Republic|School|Union|University)\b/u;
// eslint-disable-next-line sonarjs/regex-complexity, sonarjs/anchor-precedence -- vocabulary alternations over short, bounded inputs (names, 100-character windows)
const nonPersonSurface = /^(?:The|This|That|These|Those|Your|His|Her|Our|Their|United|South|North|East|West|Northern|Southern|Eastern|Western)\b|\b(?:Africa|Worship|Majesty|Excellency|City|Town|Cape)\b/u;

function personObservation(observation: DiscoveryObservation): DiscoveryObservation | null {
  const prefix = titles.exec(observation.name)?.[0] ?? '';
  const remainder = observation.name.slice(prefix.length);
  const possessive = /['’]s$/u.exec(remainder)?.[0] ?? '';
  const name = remainder.slice(0, remainder.length - possessive.length);
  const words = name.split(/\s+/u);
  if (words.length < 2 || words.length > 6 || organisationSuffix.test(name) || nonPersonSurface.test(name)
    || words.some(word => /^\p{Lu}{2,}$/u.test(word))
    || !words.every(word => /^(?:van|der|de|du|\p{Lu}[\p{L}\p{M}'’\-]+)$/u.test(word))) return null;
  const chars = Array.from(observation.text), start = observation.start + Array.from(prefix).length;
  const before = chars.slice(Math.max(0, start - 100), start).join('');
  const after = chars.slice(observation.end, Math.min(chars.length, observation.end + 100)).join('');
  if (!prefix && !possessive && !personPrefix.test(before) && !personSuffix.test(after)) return null;
  // A narrowed surface is still the exact observed name, with a rebuilt source-bound observation.
  return createObservation(observationInputSchema.strip().parse({ ...observation, name, start,
    end: observation.end - Array.from(possessive).length, extractionVersion: 'person-corpus-surfaces-v2' }));
}

/** A corpus research queue groups surfaces, never canonical people or attributed allegations. */
export function discoverPeopleForResearch(input: unknown, limit = 50) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('INVALID_PERSON_DISCOVERY_LIMIT');
  const parsed = inputSchema.parse(input);
  if (new Set(parsed.articles.map(row => row.id)).size !== parsed.articles.length
    || new Set(parsed.canonical_entities.map(row => row.id)).size !== parsed.canonical_entities.length) throw new Error('DUPLICATE_DISCOVERY_INPUT');
  const census = new Map<string, PersonDiscoveryCandidate['existingMatches']>();
  for (const entity of parsed.canonical_entities) {
    for (const form of [entity.name, ...(entity.aliases ?? [])]) {
      const key = normalizeEntityName(form), rows = census.get(key) ?? [];
      rows.push({ id: entity.id, name: entity.name, type: entity.type, matchedForm: form }); census.set(key, rows);
    }
  }
  const grouped = new Map<string, { names: Set<string>; articles: Set<string>; publishers: Set<string>;
    latest: string | null; observations: DiscoveryObservation[] }>();
  let extracted = 0;
  for (const row of [...parsed.articles].sort((a, b) => a.id.localeCompare(b.id))) {
    const source = corpusSourceFor('articles', row);
    if (!source) continue;
    for (const observation of observeCorpusSource(source)) {
      const surface = personObservation(observation);
      if (!surface) continue;
      extracted++;
      const key = normalizeEntityName(surface.name), group = grouped.get(key) ?? {
        names: new Set<string>(), articles: new Set<string>(), publishers: new Set<string>(), latest: null, observations: [],
      };
      group.names.add(surface.name); group.articles.add(row.id);
      try { group.publishers.add(new URL(row.url!).hostname.toLowerCase().replace(/^www\./u, '')); } catch { /* Source URL remains unavailable for review. */ }
      if (row.published_at && Number.isFinite(Date.parse(row.published_at))
        && (!group.latest || Date.parse(row.published_at) > Date.parse(group.latest))) group.latest = row.published_at;
      // Ten distinct source contexts are enough for research; counts retain the full input coverage.
      if (group.observations.length < 10 && !group.observations.some(item => item.sourceRecordId.split(':')[0] === row.id)) group.observations.push(surface);
      grouped.set(key, group);
    }
  }
  const candidates: PersonDiscoveryCandidate[] = [...grouped].map(([key, group]) => ({
    candidateId: sha256(stableJson(['person-discovery-surface-v1', key])), name: [...group.names].sort()[0],
    observedForms: [...group.names].sort(), distinctArticles: group.articles.size, distinctPublishers: group.publishers.size,
    latestPublishedAt: group.latest, existingMatches: census.get(key) ?? [], observations: group.observations,
    state: 'unresolved', clientVisible: false, identityEstablished: false,
  }));
  const existing = candidates.filter(row => row.existingMatches.length);
  const missing = candidates.filter(row => !row.existingMatches.length).sort((a, b) =>
    b.distinctPublishers - a.distinctPublishers || b.distinctArticles - a.distinctArticles
      || (Date.parse(b.latestPublishedAt ?? '') || 0) - (Date.parse(a.latestPublishedAt ?? '') || 0) || a.name.localeCompare(b.name));
  const selected = missing.slice(0, limit);
  const cohort = { version: 1 as const, expected_count: selected.length, targets: selected.map(row => ({
    candidate_id: row.candidateId, canonical_id: null, canonical_name: row.name, entity_type: 'person' as const,
    state: 'research_target_not_verified', source_observations: row.observations,
  })) };
  return { version: 'person-discovery-queue-v1' as const, inputSha256: sha256(stableJson(parsed)), corpusArticles: parsed.articles.length,
    censusEntities: parsed.canonical_entities.length, observedPersonSurfaces: extracted, missingCandidates: missing.length,
    existingCandidateNames: existing.length, selected, existing, cohort, candidateCount: selected.length,
    identityEstablished: false as const, clientPublicationEligible: false as const, productionWrites: 0 as const, providerCalls: 0 as const };
}
