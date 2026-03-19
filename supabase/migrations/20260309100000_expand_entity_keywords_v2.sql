-- Expand keyword arrays for all existing entities based on
-- classifier gap analysis. Adds new party entities and FF+.
-- Individual person entities (Ramaphosa, Mkhwanazi, etc.)
-- are NOT inserted here — they require separate confirmation.

-- ============================================================
-- KEYWORD EXPANSIONS FOR EXISTING PARTY ENTITIES
-- ============================================================

UPDATE entities SET keywords = ARRAY[
  'ANC', 'African National Congress', 'Luthuli House',
  'ANC NEC', 'ANC national executive', 'ANC NEC member',
  'ANC regional chair', 'ANC Joburg region', 'ANC Johannesburg region',
  'ANC anti-GNU faction', 'ANC EFF alignment',
  'ANC provincial conference', 'ANC step aside',
  'Lesufi', 'Panyaza Lesufi',
  'Thami Ntuli', 'KZN premier',
  'Jacob Mamabolo', 'Gauteng COGTA',
  'Balaclava faction',
  'Mdumiseni Ntuli', 'Khusela Diko', 'Xola Nqola',
  'Fikile Mbalula', 'Mbalula',
  'Gwede Mantashe', 'Paul Mashatile',
  'ANC Tshwane', 'ANC Ekurhuleni', 'ANC Joburg',
  'ANC Nelson Mandela Bay', 'ANC Eastern Cape',
  'Cyril Ramaphosa', 'Ramaphosa',
  'Blade Nzimande', 'Nzimande',
  'Ace Magashule', 'Magashule',
  'Naledi Pandor', 'Pandor',
  'Pravin Gordhan', 'Gordhan',
  'Tripartite Alliance', 'ANC Youth League', 'ANCWL',
  'Government of National Unity'
] WHERE slug = 'anc';

UPDATE entities SET keywords = ARRAY[
  'DA', 'Democratic Alliance',
  'Steenhuisen', 'John Steenhuisen',
  'Zille', 'Helen Zille',
  'Msimanga', 'Solly Msimanga',
  'Hill-Lewis', 'Geordin Hill-Lewis',
  'Winde', 'Alan Winde',
  'Cameron', 'Ian Cameron',
  'Breytenbach', 'Glynnis Breytenbach',
  'Kohler Barnard', 'Dianne Kohler Barnard',
  'Schickerling', 'Lisa Schickerling',
  'Whitfield', 'Andrew Whitfield',
  'Nyati', 'Nicholas Nyati',
  'Brink', 'Cilliers Brink',
  'Phalatse', 'Mpho Phalatse',
  'Echeozonjo', 'Belinda Echeozonjo',
  'Odendaal', 'Retief Odendaal',
  'Nqaba Bhanga',
  'Yusuf Cassim',
  'DA FLC', 'DA Federal Legal Commission',
  'DA credit card', 'DA disciplinary',
  'DA Joburg', 'DA Tshwane', 'DA Western Cape',
  'DA Eastern Cape', 'Cape Town mayor',
  'DA leadership race', 'DA federal council',
  'Siviwe Gwarube', 'Gwarube', 'Ivan Meyer',
  'DA Federal Council', 'Democratic Alliance Federal'
] WHERE slug = 'da';

UPDATE entities SET keywords = ARRAY[
  'EFF', 'Economic Freedom Fighters',
  'Malema', 'Julius Malema',
  'Shivambu', 'Floyd Shivambu',
  'Mathys', 'Leigh-Ann Mathys',
  'Dunga', 'Nkululeko Dunga',
  'EFF Gauteng', 'EFF KZN',
  'EFF metro', 'EFF coalition',
  'EFF Phala Phala', 'EFF picket',
  'red berets', 'Commander in Chief',
  'Marshall Dlamini', 'CIC Malema',
  'EFF Ground Forces'
] WHERE slug = 'eff';

UPDATE entities SET keywords = ARRAY[
  'MK Party', 'MK party', 'uMkhonto weSizwe Party',
  'Zuma', 'Jacob Zuma',
  'Nomvalo', 'Sibonelo Nomvalo',
  'Skosana', 'David Skosana',
  'Shongwe', 'Crossby Vusi Shongwe',
  'Mncwango', 'Bongani Mncwango',
  'MK secretary general', 'MK SG',
  'MK restructuring', 'MK internal',
  'Solomon Mahlangu', 'MK commemoration',
  'uMkhonto weSizwe', 'MKP',
  'Jabulani Khumalo', 'Floyd Shivambu', 'Shivambu',
  'John Hlophe', 'Hlophe', 'Visvin Reddy',
  'Msholozi', 'uBaba', 'Nkandla'
] WHERE slug = 'mk-party';

UPDATE entities SET keywords = ARRAY[
  'ActionSA', 'Action SA',
  'Mashaba', 'Herman Mashaba',
  'Beaumont', 'Michael Beaumont',
  'James', 'Dereleen James',
  'Moya', 'Nasiphi Moya',
  'Khumalo', 'Xolani Khumalo',
  'Sizok''thola', 'Sizokthola',
  'Ngobeni', 'Funzi Ngobeni', 'Lerato Ngobeni',
  'Siti', 'Gavin Siti',
  'Radebe', 'Duma Radebe',
  'ActionSA Tshwane', 'ActionSA Ekurhuleni',
  'ActionSA Joburg', 'ActionSA KZN',
  'Moja Love drug bust', 'Windsor East shooting'
] WHERE slug = 'actionsa';

UPDATE entities SET keywords = ARRAY[
  'Patriotic Alliance', 'PA',
  'Gayton McKenzie', 'McKenzie',
  'Kunene', 'Kenny Kunene',
  'PA Joburg', 'PA coalition',
  'PA GNU withdrawal', 'PA sports minister',
  'Pothole Alliance'
] WHERE slug = 'patriotic-alliance';

UPDATE entities SET keywords = ARRAY[
  'IFP', 'Inkatha Freedom Party',
  'Mncwango', 'Albert Mncwango',
  'Velenkosini Hlabisa', 'Hlabisa',
  'IFP KZN', 'IFP coalition',
  'Inkatha', 'Mangosuthu Buthelezi', 'Buthelezi', 'Prince Mangosuthu'
] WHERE slug = 'ifp';

UPDATE entities SET keywords = ARRAY[
  'ATM', 'African Transformation Movement',
  'John Senona', 'Senona',
  'ATM Ekurhuleni', 'ATM speaker',
  'Vuyo Zungula', 'Zungula'
] WHERE slug = 'atm';

UPDATE entities SET keywords = ARRAY[
  'NFP', 'National Freedom Party',
  'Zanele kaMagwaza-Msibi', 'kaMagwaza-Msibi'
] WHERE slug = 'nfp';

UPDATE entities SET keywords = ARRAY[
  'UDM', 'United Democratic Movement',
  'Bantu Holomisa', 'Holomisa', 'General Holomisa'
] WHERE slug = 'udm';

UPDATE entities SET keywords = ARRAY[
  'COPE', 'Congress of the People',
  'Mosiuoa Lekota', 'Lekota', 'Terror Lekota'
] WHERE slug = 'cope';

UPDATE entities SET keywords = ARRAY[
  'Rise Mzansi', 'RISE',
  'Zibi', 'Songezo Zibi',
  'Makashule Gana', 'Gana',
  'SCOPA', 'Standing Committee on Public Accounts',
  'Unite for Change',
  'Rebecca Oppenheimer donor'
] WHERE slug = 'rise-mzansi';

UPDATE entities SET keywords = ARRAY[
  'BOSA', 'Build One South Africa',
  'Mmusi Maimane', 'Maimane'
] WHERE slug = 'bosa';

UPDATE entities SET keywords = ARRAY[
  'GOOD Party', 'GOOD',
  'Patricia de Lille', 'De Lille'
] WHERE slug = 'good';

UPDATE entities SET keywords = ARRAY[
  'ACDP', 'African Christian Democratic Party',
  'Kenneth Meshoe', 'Meshoe'
] WHERE slug = 'acdp';

-- ============================================================
-- NEW PARTY ENTITIES
-- ============================================================

INSERT INTO entities (name, slug, type, keywords) VALUES
(
  'Freedom Front Plus',
  'ff-plus',
  'political_party',
  ARRAY['FF+', 'Freedom Front Plus', 'Wouter Wessels', 'Wessels', 'Pieter Groenewald']
),
(
  'Afrika Mayibuye Movement',
  'afrika-mayibuye-movement',
  'political_party',
  ARRAY['Afrika Mayibuye Movement', 'AMM', 'Mayibuye', 'Mayibuye Afrika',
        'Floyd Shivambu', 'Shivambu AMM',
        'Shivambu MK expelled', 'Shivambu EFF departure',
        'Shepherd Bushiri Malawi', 'Shivambu Bushiri',
        'VBS Shivambu', 'Brian Shivambu', 'Sgameka',
        'Nolubabalo Mcinga',
        'Bongani Mncwango MK',
        'Mayibuye convention', 'Mayibuye 2026']
),
(
  'Abantu Integrity Movement',
  'abantu-integrity-movement',
  'political_party',
  ARRAY['Abantu Integrity Movement', 'Khusta Jack', 'Mkhuseli Jack']
),
(
  'Northern Alliance NMB',
  'northern-alliance-nmb',
  'political_party',
  ARRAY['Northern Alliance', 'Gary van Niekerk', 'Van Niekerk NMB']
)
ON CONFLICT (slug) DO UPDATE SET keywords = EXCLUDED.keywords;
