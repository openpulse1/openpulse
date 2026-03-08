-- Expand keyword arrays based on no_match article analysis
-- Also add missing political entities

-- ============================================================
-- KEYWORD EXPANSIONS FOR EXISTING ENTITIES
-- ============================================================

-- ANC: add key figures appearing in missed articles
UPDATE entities SET keywords = ARRAY[
  'ANC', 'African National Congress', 'Cyril Ramaphosa', 'Ramaphosa',
  'Gwede Mantashe', 'Mantashe', 'Fikile Mbalula', 'Mbalula',
  'Paul Mashatile', 'Mashatile', 'Panyaza Lesufi', 'Lesufi',
  'Blade Nzimande', 'Nzimande', 'Ace Magashule', 'Magashule',
  'Naledi Pandor', 'Pandor', 'Pravin Gordhan', 'Gordhan',
  'Luthuli House', 'Tripartite Alliance',
  'ANC Youth League', 'ANCWL', 'ANC NEC',
  'Government of National Unity'
] WHERE slug = 'anc';

-- DA: add current leadership missing from keywords
UPDATE entities SET keywords = ARRAY[
  'DA', 'Democratic Alliance', 'John Steenhuisen', 'Steenhuisen',
  'Helen Zille', 'Zille', 'Geordin Hill-Lewis', 'Hill-Lewis',
  'Siviwe Gwarube', 'Gwarube', 'Ivan Meyer',
  'DA Federal Council', 'Democratic Alliance Federal'
] WHERE slug = 'da';

-- EFF: REMOVE Floyd Shivambu (defected to MK Party), add new SG
UPDATE entities SET keywords = ARRAY[
  'EFF', 'Economic Freedom Fighters', 'Julius Malema', 'Malema',
  'Marshall Dlamini', 'Commander in Chief', 'CIC Malema',
  'Red Berets', 'EFF Ground Forces'
] WHERE slug = 'eff';

-- MK Party: ADD Floyd Shivambu (joined from EFF), add other key figures
UPDATE entities SET keywords = ARRAY[
  'MK Party', 'MK party', 'uMkhonto weSizwe Party', 'uMkhonto weSizwe',
  'MKP', 'Jacob Zuma', 'Zuma', 'Jabulani Khumalo',
  'Floyd Shivambu', 'Shivambu',
  'John Hlophe', 'Hlophe', 'Visvin Reddy',
  'Msholozi', 'uBaba', 'Nkandla'
] WHERE slug = 'mk-party';

-- ActionSA: add deputy president
UPDATE entities SET keywords = ARRAY[
  'ActionSA', 'Action SA', 'Herman Mashaba', 'Mashaba',
  'Michael Beaumont', 'Beaumont'
] WHERE slug = 'actionsa';

-- PA: add ministerial context
UPDATE entities SET keywords = ARRAY[
  'Patriotic Alliance', 'Gayton McKenzie', 'McKenzie',
  'Kenny Kunene', 'Kunene'
] WHERE slug = 'patriotic-alliance';

-- ============================================================
-- NEW ENTITIES: Missing SA political parties
-- ============================================================

INSERT INTO entities (name, slug, type, keywords) VALUES
(
  'Congress of the People',
  'cope',
  'political_party',
  ARRAY['COPE', 'Congress of the People', 'Mosiuoa Lekota', 'Lekota', 'Terror Lekota']
),
(
  'Rise Mzansi',
  'rise-mzansi',
  'political_party',
  ARRAY['Rise Mzansi', 'Songezo Zibi', 'Zibi']
),
(
  'Build One South Africa',
  'bosa',
  'political_party',
  ARRAY['BOSA', 'Build One South Africa', 'Mmusi Maimane', 'Maimane']
),
(
  'GOOD Party',
  'good',
  'political_party',
  ARRAY['GOOD Party', 'GOOD', 'Patricia de Lille', 'de Lille', 'De Lille']
),
(
  'African Christian Democratic Party',
  'acdp',
  'political_party',
  ARRAY['ACDP', 'African Christian Democratic Party', 'Kenneth Meshoe', 'Meshoe']
)
ON CONFLICT (slug) DO NOTHING;
