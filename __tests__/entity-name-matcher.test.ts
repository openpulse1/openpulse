import { describe, expect, it } from 'vitest';
import {
  entityIdentityAliases,
  entitySurfaceForms,
  matchEntityNames,
  normalizeEntityName,
} from '@/lib/ai/entity-name-matcher';
import type { Entity } from '@/types';

// ---------------------------------------------------------------------------
// The matcher replaced a substring/first-token predicate whose winner depended
// on database row order. These tests pin the three failures that motivated the
// change (first-name binding, ANC-versus-league, order dependence) and the
// behaviour that replaced them: exact normalised matching, abstention on
// ambiguity, and deduplication.
//
// They also pin the identity-alias contract: only the canonical name and the
// explicit alias fields identify an entity. Topic keywords never do.
// ---------------------------------------------------------------------------

function entity(partial: Partial<Entity> & Pick<Entity, 'id' | 'name'>): Entity {
  return {
    slug: partial.id,
    type: 'person',
    keywords: [],
    metadata: {},
    active: true,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...partial,
  };
}

// The three active Jacobs that exist among the real entities. Their shortened
// forms are explicit identity aliases, not topic keywords.
const jacobs = [
  entity({ id: 'e-khawe', name: 'Jacob Khawe', keywords: ['water', 'Emfuleni mayor'], metadata: { aliases: ['Khawe'] } }),
  entity({ id: 'e-mamabolo', name: 'Jacob Mamabolo', keywords: ['corruption', 'Gauteng COGTA MEC'], metadata: { aliases: ['Mamabolo'] } }),
  entity({ id: 'e-zuma', name: 'Jacob Zuma', keywords: ['state capture'], metadata: { aliases: ['Zuma'] } }),
];

// ANC and its leagues. There is no entity literally named "ANC"; the acronym is
// carried as an explicit identity alias on the Congress only.
const ancGroup = [
  entity({ id: 'e-anc', name: 'African National Congress', type: 'political_party', keywords: ['GNU stability', 'cadre deployment'], metadata: { aliases: ['ANC'] } }),
  entity({ id: 'e-ancwl', name: "ANC Women's League", type: 'political_party', keywords: ['league conference'], metadata: { aliases: ["ANC Women's League"] } }),
  entity({ id: 'e-ancyl', name: 'ANC Youth League', type: 'political_party', keywords: ['league conference'], metadata: { aliases: ['ANC Youth League'] } }),
];

describe('normalizeEntityName', () => {
  it('folds case and collapses whitespace', () => {
    expect(normalizeEntityName('  Jacob   Zuma ')).toBe('jacob zuma');
  });

  it('treats punctuation and apostrophes as separators', () => {
    expect(normalizeEntityName("ANC Women's League")).toBe('anc women s league');
    expect(normalizeEntityName('ANC Womens League')).toBe('anc womens league');
    expect(normalizeEntityName('Paul O’Sullivan')).toBe('paul o sullivan');
    expect(normalizeEntityName('KwaZulu-Natal')).toBe('kwazulu natal');
  });

  it('normalises the same name alike with and without an apostrophe', () => {
    expect(normalizeEntityName("Paul O'Sullivan")).toBe(normalizeEntityName('Paul O Sullivan'));
  });

  it('preserves diacritics', () => {
    expect(normalizeEntityName('Fikilé')).toBe('fikilé');
    expect(normalizeEntityName('Fikile')).toBe('fikile');
  });

  it('preserves non-Latin script rather than emptying it', () => {
    expect(normalizeEntityName('Зума')).toBe('зума');
    expect(normalizeEntityName('祖马')).toBe('祖马');
  });
});

describe('first-name binding', () => {
  it('does not infer a bare first name from a longer canonical name', () => {
    expect(matchEntityNames(['Jacob'], jacobs)).toEqual([]);
  });

  it('resolves a full name to the right person', () => {
    expect(matchEntityNames(['Jacob Zuma'], jacobs).map((m) => m.entity_id)).toEqual(['e-zuma']);
    expect(matchEntityNames(['Jacob Mamabolo'], jacobs).map((m) => m.entity_id)).toEqual(['e-mamabolo']);
    expect(matchEntityNames(['Jacob Khawe'], jacobs).map((m) => m.entity_id)).toEqual(['e-khawe']);
  });

  it('does not change its answer when the entity order changes', () => {
    const forward = matchEntityNames(['Jacob Zuma'], jacobs);
    const reversed = matchEntityNames(['Jacob Zuma'], [...jacobs].reverse());
    const shuffled = matchEntityNames(['Jacob Zuma'], [jacobs[1]!, jacobs[2]!, jacobs[0]!]);
    expect(forward).toEqual(reversed);
    expect(forward).toEqual(shuffled);
  });
});

describe('ANC and its leagues', () => {
  it('binds "ANC" to the African National Congress, not to a league', () => {
    expect(matchEntityNames(['ANC'], ancGroup).map((m) => m.entity_id)).toEqual(['e-anc']);
  });

  it('binds each league by its own name', () => {
    expect(matchEntityNames(["ANC Women's League"], ancGroup).map((m) => m.entity_id)).toEqual(['e-ancwl']);
    expect(matchEntityNames(['ANC Youth League'], ancGroup).map((m) => m.entity_id)).toEqual(['e-ancyl']);
  });

  it('abstains when a name genuinely matches two entities', () => {
    const ambiguous = [
      entity({ id: 'e-a', name: 'ANC', type: 'political_party' }),
      entity({ id: 'e-b', name: 'ANC', type: 'political_party' }),
    ];
    expect(matchEntityNames(['ANC'], ambiguous)).toEqual([]);
  });
});

describe('two distinct people with the same normalised full name', () => {
  const sameName = [
    entity({ id: 'e-1', name: 'Jacob Mamabolo' }),
    entity({ id: 'e-2', name: 'Jacob Mamabolo' }),
  ];

  it('abstains instead of choosing one', () => {
    expect(matchEntityNames(['Jacob Mamabolo'], sameName)).toEqual([]);
  });

  it('still abstains regardless of order', () => {
    expect(matchEntityNames(['Jacob Mamabolo'], [...sameName].reverse())).toEqual([]);
  });
});

describe('safe normalisation of real input', () => {
  it('matches on case, whitespace and punctuation differences', () => {
    const target = [entity({ id: 'e-os', name: "Paul O'Sullivan", metadata: { aliases: ['O’Sullivan'] } })];
    for (const variant of ['paul o sullivan', "  PAUL  O'SULLIVAN  ", 'Paul O’Sullivan', 'Paul O`Sullivan']) {
      expect(matchEntityNames([variant], target).map((m) => m.entity_id)).toEqual(['e-os']);
    }
  });

  it('does not match a different name that merely shares a prefix', () => {
    const target = [entity({ id: 'e-anc', name: 'African National Congress', metadata: { aliases: ['ANC'] } })];
    expect(matchEntityNames(['ANC Women'], target)).toEqual([]);
  });
});

describe('diacritics and non-Latin text', () => {
  it('keeps diacritic variants distinct', () => {
    const target = [
      entity({ id: 'e-plain', name: 'Fikile' }),
      entity({ id: 'e-accent', name: 'Fikilé' }),
    ];
    expect(matchEntityNames(['Fikilé'], target).map((m) => m.entity_id)).toEqual(['e-accent']);
    expect(matchEntityNames(['Fikile'], target).map((m) => m.entity_id)).toEqual(['e-plain']);
  });

  it('matches non-Latin names exactly', () => {
    const target = [entity({ id: 'e-zuma', name: 'Зума' })];
    expect(matchEntityNames(['Зума'], target).map((m) => m.entity_id)).toEqual(['e-zuma']);
    expect(matchEntityNames(['зума'], target).map((m) => m.entity_id)).toEqual(['e-zuma']);
  });
});

describe('verified identity aliases', () => {
  it('matches only identity aliases the entity actually carries', () => {
    const target = [entity({ id: 'e-zuma', name: 'Jacob Zuma', metadata: { aliases: ['Zuma', 'Msholozi'] } })];
    expect(matchEntityNames(['Zuma'], target).map((m) => m.entity_id)).toEqual(['e-zuma']);
    expect(matchEntityNames(['Msholozi'], target).map((m) => m.entity_id)).toEqual(['e-zuma']);
    // an alias the entity does not carry is not invented
    expect(matchEntityNames(['JZ'], target)).toEqual([]);
  });

  it('reads a single alias from metadata.alias as well as the aliases array', () => {
    const target = entity({ id: 'e-1', name: 'Cyril Ramaphosa', metadata: { alias: 'Matamela Ramaphosa' } });
    expect(entityIdentityAliases(target)).toEqual(['matamela ramaphosa']);
    expect(matchEntityNames(['Matamela Ramaphosa'], [target]).map((m) => m.entity_id)).toEqual(['e-1']);
  });

  it('exposes exactly the canonical name plus explicit aliases, never keywords', () => {
    const target = entity({
      id: 'e-1',
      name: 'Cyril Ramaphosa',
      // "Ramaphosa" here is a topic keyword, not an identity alias: it must not
      // become a surface form.
      keywords: ['Ramaphosa', 'the President', 'water', 'load shedding'],
      metadata: { alias: 'Matamela Ramaphosa' },
    });
    const forms = entitySurfaceForms(target);
    expect(forms).toEqual(expect.arrayContaining(['cyril ramaphosa', 'matamela ramaphosa']));
    expect(forms).not.toContain('ramaphosa');
    expect(forms).not.toContain('the president');
    expect(forms).not.toContain('water');
    expect(forms).not.toContain('load shedding');
  });
});

describe('topic keywords never identify an entity', () => {
  // The defect this guards against: a previous candidate treated the entity
  // keyword array as identity aliases, so a topic word could bind an entity.
  const topicEntities = [
    entity({ id: 'e-khawe', name: 'Jacob Khawe', keywords: ['water', 'sanitation'] }),
    entity({ id: 'e-mamabolo', name: 'Jacob Mamabolo', keywords: ['corruption', 'state capture'] }),
    entity({ id: 'e-anc', name: 'African National Congress', type: 'political_party', keywords: ['corruption', 'GNU stability', 'cadre deployment'] }),
  ];

  it.each(['water', 'sanitation', 'corruption', 'state capture', 'GNU stability', 'cadre deployment'])(
    'does not bind the topic keyword %j to any entity',
    (keyword) => {
      expect(matchEntityNames([keyword], topicEntities)).toEqual([]);
    }
  );

  it('still binds the same entities by their canonical name', () => {
    expect(matchEntityNames(['Jacob Khawe'], topicEntities).map((m) => m.entity_id)).toEqual(['e-khawe']);
    expect(matchEntityNames(['African National Congress'], topicEntities).map((m) => m.entity_id)).toEqual(['e-anc']);
  });

  it('does not bind an entity when a topic word is repeated across several entities', () => {
    // "corruption" appears on two entities; neither may be chosen, and the
    // result must be empty rather than resolved by order.
    expect(matchEntityNames(['corruption'], topicEntities)).toEqual([]);
    expect(matchEntityNames(['corruption'], [...topicEntities].reverse())).toEqual([]);
  });

  it('matches a real identity alongside an ignored topic word', () => {
    const mentions = matchEntityNames(['corruption', 'Jacob Khawe'], topicEntities);
    expect(mentions.map((m) => m.entity_id)).toEqual(['e-khawe']);
  });
});

describe('deduplication and order independence', () => {
  it('collapses repeated extracted names to one mention', () => {
    const target = [entity({ id: 'e-zuma', name: 'Jacob Zuma' })];
    const mentions = matchEntityNames(['Jacob Zuma', 'jacob zuma', 'JACOB ZUMA'], target);
    expect(mentions).toHaveLength(1);
    expect(mentions[0]!.entity_id).toBe('e-zuma');
  });

  it('keeps distinct entities in first-seen order', () => {
    const mentions = matchEntityNames(['Jacob Zuma', 'Jacob Khawe'], jacobs);
    expect(mentions.map((m) => m.entity_id)).toEqual(['e-zuma', 'e-khawe']);
  });

  it('produces the same result for every permutation of entity order', () => {
    const permutations = [
      jacobs,
      [...jacobs].reverse(),
      [jacobs[1]!, jacobs[2]!, jacobs[0]!],
      [jacobs[2]!, jacobs[0]!, jacobs[1]!],
    ];
    const results = permutations.map((p) => matchEntityNames(['Jacob Zuma', 'Khawe'], p));
    for (const r of results) expect(r).toEqual(results[0]);
  });

  it('carries the requested confidence and a neutral sentiment', () => {
    const mention = matchEntityNames(['Jacob Zuma'], jacobs)[0]!;
    expect(mention).toEqual({ entity_id: 'e-zuma', sentiment_score: 0, confidence: 0.6 });
  });

  it('returns nothing for empty input', () => {
    expect(matchEntityNames([], jacobs)).toEqual([]);
    expect(matchEntityNames(['   '], jacobs)).toEqual([]);
  });
});
