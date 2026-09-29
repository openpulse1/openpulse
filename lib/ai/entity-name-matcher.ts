import type { Entity, EntityMention } from '@/types';

/**
 * Deterministic entity-name matching for the classification fallback.
 *
 * The previous matcher bound an extracted name to an entity when the entity's
 * name was a substring of it, or when the name contained the entity's first
 * token. Both rules are unsound: "ANC" bound to ANC Women's League rather than
 * to the African National Congress, and "Jacob" bound to whichever of the three
 * active Jacobs the database happened to return first. `Array.prototype.find`
 * made the winner depend on row order, so the same article reclassified twice
 * could be attributed to two different people.
 *
 * This matcher binds only on an exact, normalised match against an *identity*
 * form the entity carries: its canonical name and its established aliases.
 * Nothing else is a name. An extracted name that matches more than one entity is
 * not resolved at all; abstaining is the correct outcome when the evidence
 * cannot tell two identities apart.
 */

/**
 * Identity-alias contract.
 *
 * Only two sources are read, and both must be identity forms:
 *
 *  1. `entities.name` — the canonical name. Always an identity form.
 *  2. `entities.metadata.aliases` (array) and `entities.metadata.alias`
 *     (string) — explicitly entered aliases. The key name states the purpose is
 *     identity, not topic.
 *
 * `entities.keywords` is deliberately NOT read. That array mixes topic phrases
 * ("water", "corruption", "load shedding", "GNU stability") with occasional name
 * forms, and its purpose is topic classification, not identity. `getEntityAliases`
 * in `lib/ai/agent-context.ts` and `entityAliases` in `app/api/entities/search/route.ts`
 * do merge keywords into a display/search alias list, but that is a search aid,
 * not a statement that every keyword identifies the entity. Reusing that
 * behaviour for identity would let a topic word bind an entity, and would make
 * an entity with the keyword "water" match every "water" in the corpus.
 *
 * Alias provenance is a separate data-governance concern: the field name records
 * identity intent, not evidence of review. The matcher trusts explicitly stored
 * aliases and does not infer aliases from keywords. Entry and promotion policy
 * must validate aliases before storing them; this matcher does not implement
 * that workflow. Existing alias data must be inspected independently of whether
 * a repository writer can be found.
 */

/** Lower-case, whitespace-collapsed, punctuation-to-space form. Diacritics and
 *  non-Latin characters are preserved, so "Fikile" and "Fikilé" stay distinct
 *  and a non-Latin script is not silently emptied. Apostrophes become spaces so
 *  "O'Sullivan", "O’Sullivan" and "O Sullivan" normalise alike. */
export function normalizeEntityName(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[’'`]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  }
  return typeof value === 'string' && value.trim().length > 0 ? [value] : [];
}

function metadataOf(entity: Entity): Record<string, unknown> {
  return entity.metadata && typeof entity.metadata === 'object' && !Array.isArray(entity.metadata)
    ? (entity.metadata as Record<string, unknown>)
    : {};
}

/** The established identity aliases for an entity: the explicit alias fields
 *  only. Keywords are excluded by design; see the contract note above. */
export function entityIdentityAliases(entity: Entity): string[] {
  const metadata = metadataOf(entity);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const alias of [...asStringArray(metadata.aliases), ...asStringArray(metadata.alias)]) {
    const normalized = normalizeEntityName(alias);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

/** Every identity surface form the entity can be matched on: its canonical name
 *  and its established aliases, each normalised. Keywords are not identity
 *  forms and are never included. */
export function entitySurfaceForms(entity: Entity): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const form of [entity.name, ...entityIdentityAliases(entity)]) {
    const normalized = normalizeEntityName(form);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

/** Build a map from normalised identity form to the ids of every entity that
 *  carries it. A form shared by two entities maps to both, so the match can
 *  abstain rather than pick one by load order. */
function buildSurfaceIndex(entities: readonly Entity[]): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const entity of entities) {
    for (const form of entitySurfaceForms(entity)) {
      const list = index.get(form);
      if (!list) {
        index.set(form, [entity.id]);
      } else if (!list.includes(entity.id)) {
        list.push(entity.id);
      }
    }
  }
  return index;
}

/**
 * Match extracted names to entities by exact normalised identity form.
 *
 * - Multiple extracted names that resolve to the same entity produce one
 *   mention (deduplicated by entity id), in first-seen order.
 * - A name that matches more than one entity is dropped, not guessed.
 * - A name that matches nothing is left unmatched.
 * - A topic keyword can never bind an entity, because keywords are not identity
 *   forms.
 * - The result does not depend on the order of `entities`.
 */
export function matchEntityNames(
  names: readonly string[],
  entities: readonly Entity[],
  confidence = 0.6
): EntityMention[] {
  if (names.length === 0) return [];

  const index = buildSurfaceIndex(entities);
  const mentions: EntityMention[] = [];
  const seen = new Set<string>();

  for (const name of names) {
    const normalized = normalizeEntityName(name);
    if (!normalized) continue;
    const candidates = index.get(normalized);
    // no match, or ambiguous: an unresolved name is not an entity mention
    if (!candidates || candidates.length !== 1) continue;
    const entityId = candidates[0]!;
    if (seen.has(entityId)) continue;
    seen.add(entityId);
    mentions.push({ entity_id: entityId, sentiment_score: 0, confidence });
  }
  return mentions;
}
