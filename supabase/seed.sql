-- OpenPulse Seed Data
-- SA political party entities and RSS feed sources

-- ============================================================
-- ENTITIES: South African Political Parties
-- ============================================================
INSERT INTO entities (name, slug, type, keywords) VALUES
(
  'African National Congress',
  'anc',
  'political_party',
  ARRAY['ANC', 'African National Congress', 'Cyril Ramaphosa', 'Ramaphosa', 'Gwede Mantashe', 'Mantashe', 'Fikile Mbalula', 'Mbalula', 'Paul Mashatile', 'Mashatile', 'Panyaza Lesufi', 'Lesufi', 'Blade Nzimande', 'Nzimande', 'Ace Magashule', 'Magashule', 'Naledi Pandor', 'Pandor', 'Pravin Gordhan', 'Gordhan', 'Luthuli House', 'Tripartite Alliance', 'ANC Youth League', 'ANCWL', 'ANC NEC', 'Government of National Unity']
),
(
  'Democratic Alliance',
  'da',
  'political_party',
  ARRAY['DA', 'Democratic Alliance', 'John Steenhuisen', 'Steenhuisen', 'Helen Zille', 'Zille', 'Geordin Hill-Lewis', 'Hill-Lewis', 'Siviwe Gwarube', 'Gwarube', 'Ivan Meyer', 'DA Federal Council', 'Democratic Alliance Federal']
),
(
  'Economic Freedom Fighters',
  'eff',
  'political_party',
  ARRAY['EFF', 'Economic Freedom Fighters', 'Julius Malema', 'Malema', 'Marshall Dlamini', 'Commander in Chief', 'CIC Malema', 'Red Berets', 'EFF Ground Forces']
),
(
  'uMkhonto weSizwe Party',
  'mk-party',
  'political_party',
  ARRAY['MK Party', 'MK party', 'uMkhonto weSizwe Party', 'uMkhonto weSizwe', 'MKP', 'Jacob Zuma', 'Zuma', 'Jabulani Khumalo', 'Floyd Shivambu', 'Shivambu', 'John Hlophe', 'Hlophe', 'Visvin Reddy', 'Msholozi', 'uBaba', 'Nkandla']
),
(
  'ActionSA',
  'actionsa',
  'political_party',
  ARRAY['ActionSA', 'Action SA', 'Herman Mashaba', 'Mashaba', 'Michael Beaumont', 'Beaumont']
),
(
  'Patriotic Alliance',
  'patriotic-alliance',
  'political_party',
  ARRAY['Patriotic Alliance', 'Gayton McKenzie', 'McKenzie', 'Kenny Kunene', 'Kunene']
),
(
  'Inkatha Freedom Party',
  'ifp',
  'political_party',
  ARRAY['IFP', 'Inkatha Freedom Party', 'Inkatha', 'Velenkosini Hlabisa', 'Hlabisa', 'Mangosuthu Buthelezi', 'Buthelezi', 'Prince Mangosuthu']
),
(
  'African Transformation Movement',
  'atm',
  'political_party',
  ARRAY['ATM', 'African Transformation Movement', 'Vuyo Zungula', 'Zungula']
),
(
  'National Freedom Party',
  'nfp',
  'political_party',
  ARRAY['NFP', 'National Freedom Party', 'Zanele kaMagwaza-Msibi', 'kaMagwaza-Msibi']
),
(
  'United Democratic Movement',
  'udm',
  'political_party',
  ARRAY['UDM', 'United Democratic Movement', 'Bantu Holomisa', 'Holomisa', 'General Holomisa']
),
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
  ARRAY['GOOD Party', 'Patricia de Lille', 'de Lille', 'De Lille']
),
(
  'African Christian Democratic Party',
  'acdp',
  'political_party',
  ARRAY['ACDP', 'African Christian Democratic Party', 'Kenneth Meshoe', 'Meshoe']
);

-- ============================================================
-- RSS FEEDS: South African News Sources
-- ============================================================
-- lifecycle_state is declared explicitly. The column defaults to a
-- NON-SERVING 'candidate' so that any inserter which forgets it produces a
-- safe row rather than an unproven active one; a seeded development fleet is
-- meant to serve, so it says so, and `active` must agree with it.
INSERT INTO rss_feeds (name, url, source_tier, active, lifecycle_state, lifecycle_reason)
SELECT name, url, source_tier, true, 'active', NULL FROM (VALUES
-- Tier 1: Major national publications
('News24', 'https://news.google.com/rss/search?q=site:news24.com&hl=en-ZA&gl=ZA&ceid=ZA:en', 1),
('Daily Maverick', 'https://www.dailymaverick.co.za/dmrss/', 1),
('TimesLive', 'https://www.timeslive.co.za/arc/outboundfeeds/rss/', 1),
('EWN', 'https://news.google.com/rss/search?q=site:ewn.co.za&hl=en-ZA&gl=ZA&ceid=ZA:en', 1),
('Mail and Guardian', 'https://mg.co.za/rss/', 1),
('SABC News', 'https://www.sabcnews.com/sabcnews/feed/', 1),
('IOL News', 'https://news.google.com/rss/search?q=site:iol.co.za&hl=en-ZA&gl=ZA&ceid=ZA:en', 1),
('Business Day', 'https://www.businessday.co.za/arc/outboundfeeds/rss/', 1),

-- Tier 2: Specialist and regional
('GroundUp', 'https://www.groundup.org.za/sitenews/rss/', 2),
('The Citizen', 'https://www.citizen.co.za/feed/', 2),
('Sowetan', 'https://www.sowetan.co.za/arc/outboundfeeds/rss/', 2),
('Scrolla.Africa', 'https://scrolla.africa/feed/', 2),
('Limpopo Chronicle', 'https://www.limpopochronicle.co.za/feed/', 2),
('The South African Politics', 'https://www.thesouthafrican.com/news/politics/feed/', 2),
('BizCommunity', 'https://www.bizcommunity.com/RSS.aspx?l=196&c=1', 2),
('The Witness', 'https://witness.co.za/feed/', 2),
('Lowvelder', 'https://www.citizen.co.za/lowvelder/feed/', 2),
('Zululand Observer', 'https://www.citizen.co.za/zululand-observer/feed/', 2),
('Ekurhuleni Metro', 'https://www.ekurhuleni.gov.za/feed/', 2),
('Politicsweb', 'https://www.politicsweb.co.za/rss.xml', 2)
) AS seed(name, url, source_tier);
