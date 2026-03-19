-- Insert person entities for standalone individual tracking.
-- Tier 2 (secondary to party entities at tier 1).
-- Keywords sourced from ENTITY_KEYWORDS in lib/ai/keyword-classifier.ts.
-- ON CONFLICT DO NOTHING prevents duplicates if any already exist.

INSERT INTO entities (name, slug, type, keywords, active, metadata) VALUES

-- === PRESIDENT AND FORMER PRESIDENTS ===
(
  'Cyril Ramaphosa', 'cyril-ramaphosa', 'person',
  ARRAY['Ramaphosa', 'Cyril Ramaphosa',
        'the President', 'presidency',
        'SONA', 'state of the nation',
        'Operation Vulindlela',
        'Ramaphosa GNU', 'Ramaphosa Madlanga',
        'Ramaphosa extension commission'],
  true, '{"tier": 2}'::jsonb
),
(
  'Thabo Mbeki', 'thabo-mbeki', 'person',
  ARRAY['Thabo Mbeki', 'Mbeki',
        'former president Mbeki',
        'Mbeki ANC international', 'Mbeki SADC'],
  true, '{"tier": 2}'::jsonb
),

-- === POLICE AND SECURITY CLUSTER ===
(
  'Nhlanhla Mkhwanazi', 'nhlanhla-mkhwanazi', 'person',
  ARRAY['Nhlanhla Mkhwanazi', 'Mkhwanazi',
        'KZN police commissioner', 'KZN commissioner',
        'July 6 press conference', 'July 6 allegations',
        'Mkhwanazi allegations', 'Mkhwanazi cartel'],
  true, '{"tier": 2}'::jsonb
),
(
  'Fannie Masemola', 'fannie-masemola', 'person',
  ARRAY['Fannie Masemola', 'Masemola',
        'national police commissioner', 'national commissioner SAPS'],
  true, '{"tier": 2}'::jsonb
),
(
  'Senzo Mchunu', 'senzo-mchunu', 'person',
  ARRAY['Senzo Mchunu', 'Mchunu',
        'suspended police minister', 'former police minister Mchunu',
        'Mchunu Medicare24', 'Mchunu Matlala'],
  true, '{"tier": 2}'::jsonb
),
(
  'Firoz Cachalia', 'firoz-cachalia', 'person',
  ARRAY['Firoz Cachalia', 'Cachalia',
        'acting police minister', 'minister of police Cachalia',
        'Cachalia SAPS task team'],
  true, '{"tier": 2}'::jsonb
),
(
  'Shadrack Sibiya', 'shadrack-sibiya', 'person',
  ARRAY['Shadrack Sibiya', 'Sibiya',
        'suspended deputy national commissioner',
        'Crime Detection Sibiya', 'Sibiya Medicare24',
        'Sibiya Matlala', 'Sibiya PKTT'],
  true, '{"tier": 2}'::jsonb
),
(
  'Bheki Cele', 'bheki-cele', 'person',
  ARRAY['Bheki Cele', 'Cele',
        'former police minister Cele'],
  true, '{"tier": 2}'::jsonb
),
(
  'Nathi Mthethwa', 'nathi-mthethwa', 'person',
  ARRAY['Nathi Mthethwa', 'Mthethwa',
        'former police minister Mthethwa'],
  true, '{"tier": 2}'::jsonb
),
(
  'Lesetja Senona', 'lesetja-senona', 'person',
  ARRAY['Lesetja Senona', 'Senona',
        'KZN Hawks head', 'KwaZulu-Natal Hawks',
        'Senona Matlala', 'Senona Mkhwanazi'],
  true, '{"tier": 2}'::jsonb
),
(
  'Richard Shibiri', 'richard-shibiri', 'person',
  ARRAY['Richard Shibiri', 'Shibiri',
        'suspended organised crime head', 'SAPS organised crime',
        'Shibiri Medicare24', 'Shibiri Matlala'],
  true, '{"tier": 2}'::jsonb
),
(
  'Julius Mkhwanazi EMPD', 'julius-mkhwanazi-empd', 'person',
  ARRAY['Julius Mkhwanazi', 'EMPD deputy chief',
        'Ekurhuleni metro police chief',
        'Julius Mkhwanazi commission'],
  true, '{"tier": 2}'::jsonb
),
(
  'Dumisani Khumalo', 'dumisani-khumalo', 'person',
  ARRAY['Dumisani Khumalo', 'Khumalo Crime Intelligence',
        'Crime Intelligence head arrested',
        'Philani Lushaba', 'Josias Lekalakala',
        'Dineo Mokwele', 'Crime Intelligence arrests'],
  true, '{"tier": 2}'::jsonb
),

-- === MADLANGA / CARTEL FIGURES ===
(
  'Vusimuzi Matlala', 'vusimuzi-matlala', 'person',
  ARRAY['Vusimuzi Matlala', 'Cat Matlala', 'Matlala',
        'Medicare24', 'R360 million SAPS tender',
        'R360m tender', 'Medicare24 tender',
        'Matlala cartel', 'Matlala Ekurhuleni',
        'Matlala CAT Security', 'CAT Security',
        'Matlala attempted murder', 'Matlala WhatsApp',
        'Matlala Mogotsi', 'Matlala Carrim'],
  true, '{"tier": 2}'::jsonb
),
(
  'Brown Mogotsi', 'brown-mogotsi', 'person',
  ARRAY['Brown Mogotsi', 'Mogotsi',
        'Mogotsi contempt', 'Mogotsi medical certificate',
        'Mogotsi commission', 'Mogotsi Matlala',
        'Mogotsi Mchunu', 'Mogotsi Carrim',
        'Mogotsi Foundation', 'Mogotsi North West tender',
        'Mogotsi Maumela'],
  true, '{"tier": 2}'::jsonb
),
(
  'Suliman Carrim', 'suliman-carrim', 'person',
  ARRAY['Suliman Carrim', 'Suleiman Carrim', 'Carrim',
        'Carrim Medicare24', 'Carrim Matlala',
        'Carrim WhatsApp', 'Carrim investment',
        'Suliman Carrim Investment Holdings',
        'Fusion Tactical Group',
        'Ngaka Modiri Molema ANC', 'Ngaka Modiri Molema',
        'Carrim Mogotsi', 'Carrim Mchunu',
        'Ziggy Carrim', 'Tamiez Carrim',
        'Hangwani Maumela Carrim'],
  true, '{"tier": 2}'::jsonb
),
(
  'Hangwani Maumela', 'hangwani-maumela', 'person',
  ARRAY['Hangwani Maumela', 'Morgan Maumela', 'Maumela',
        'Tembisa Hospital syndicate', 'Tembisa looting',
        'R2.3 billion Tembisa', 'SIU Maumela',
        'MHR Maumela Family Trust',
        'Maumela Bantry Bay', 'Maumela Pagani',
        'Maumela Ramaphosa nephew', 'Hope Mudau',
        'Maumela CAT Security', 'Aloo Construction',
        'VHY 458 Security', 'Maumela NPA dossier',
        'SIU Black Pepper', 'Maumela Sandton mansion'],
  true, '{"tier": 2}'::jsonb
),
(
  'Paul O''Sullivan', 'paul-osullivan', 'person',
  ARRAY['Paul O''Sullivan', 'O''Sullivan',
        'forensic investigator O''Sullivan',
        'O''Sullivan SAPS', 'O''Sullivan IPID',
        'O''Sullivan Mkhwanazi', 'O''Sullivan defamation',
        'O''Sullivan ad hoc committee',
        'O''Sullivan walked out'],
  true, '{"tier": 2}'::jsonb
),

-- === CABINET MINISTERS ===
(
  'Kgosientsho Ramokgopa', 'kgosientsho-ramokgopa', 'person',
  ARRAY['Kgosientsho Ramokgopa', 'Sputla Ramokgopa', 'Ramokgopa', 'Sputla',
        'electricity minister', 'minister of electricity',
        'IRP 2025', 'Integrated Resource Plan',
        'NTCOSA', 'National Transmission Company',
        'Eskom unbundling', 'wholesale electricity market',
        'energy availability factor', 'load shedding end'],
  true, '{"tier": 2}'::jsonb
),
(
  'Aaron Motsoaledi', 'aaron-motsoaledi', 'person',
  ARRAY['Aaron Motsoaledi', 'Motsoaledi',
        'minister of health', 'NHI',
        'National Health Insurance',
        'Motsoaledi NHI', 'public healthcare SA'],
  true, '{"tier": 2}'::jsonb
),
(
  'Leon Schreiber', 'leon-schreiber', 'person',
  ARRAY['Leon Schreiber', 'Schreiber',
        'Home Affairs minister', 'minister of home affairs',
        'ETA Home Affairs', 'electronic travel authorisation',
        'Schreiber immigration reform'],
  true, '{"tier": 2}'::jsonb
),
(
  'Dion George', 'dion-george', 'person',
  ARRAY['Dion George', 'George DA',
        'Forestry Fisheries Environment minister',
        'Willie Aucamp', 'Aucamp minister',
        'DA resignation George',
        'captive lion hunting DA',
        'DA credit card Steenhuisen',
        'DA FLC George', 'COP30 South Africa',
        'illicit wildlife trafficking DA'],
  true, '{"tier": 2}'::jsonb
),

-- === PREMIERS ===
(
  'Panyaza Lesufi', 'panyaza-lesufi', 'person',
  ARRAY['Panyaza Lesufi', 'Lesufi',
        'Gauteng premier', 'premier Gauteng',
        'Lesufi SACP', 'Lesufi ANC'],
  true, '{"tier": 2}'::jsonb
),

-- === METRO MAYORS AND LOCAL POLITICIANS ===
(
  'Nkosindiphile Xhakaza', 'nkosindiphile-xhakaza', 'person',
  ARRAY['Nkosindiphile Xhakaza', 'Nkosiphindile Xhakaza', 'Xhakaza',
        'Ekurhuleni mayor', 'mayor Ekurhuleni',
        'Xhakaza News24 interdict', 'Xhakaza gag order',
        'Mpho Mafole murder', 'Bongani Mfito'],
  true, '{"tier": 2}'::jsonb
),
(
  'Dada Morero', 'dada-morero', 'person',
  ARRAY['Dada Morero', 'Morero',
        'Joburg mayor', 'mayor Johannesburg',
        'ANC Joburg regional chair',
        'Government of Local Unity', 'GLU Joburg'],
  true, '{"tier": 2}'::jsonb
),
(
  'Herman Mashaba', 'herman-mashaba', 'person',
  ARRAY['Herman Mashaba', 'Mashaba',
        'ActionSA leader', 'ActionSA Joburg',
        'Black Like Me', 'Mashaba Joburg mayor'],
  true, '{"tier": 2}'::jsonb
),
(
  'Helen Zille', 'helen-zille', 'person',
  ARRAY['Helen Zille', 'Zille',
        'DA Joburg mayoral candidate',
        'Zille Joburg', 'Zille water',
        'Zille privatisation', 'Pothole Alliance',
        'Iron Lady DA'],
  true, '{"tier": 2}'::jsonb
),
(
  'Kenny Kunene', 'kenny-kunene', 'person',
  ARRAY['Kenny Kunene', 'Kunene',
        'PA Joburg mayoral candidate',
        'Kunene Joburg', 'Patriotic Alliance Joburg'],
  true, '{"tier": 2}'::jsonb
),
(
  'Nasiphi Moya', 'nasiphi-moya', 'person',
  ARRAY['Nasiphi Moya', 'Moya ActionSA',
        'Tshwane mayor', 'mayor Tshwane',
        'ActionSA Tshwane mayor',
        'Moya HIV council', 'Moya crime raids'],
  true, '{"tier": 2}'::jsonb
),
(
  'Jongizizwe Dlabathi', 'jongizizwe-dlabathi', 'person',
  ARRAY['Jongizizwe Dlabathi', 'Dlabathi',
        'ANC Ekurhuleni regional chair', 'Dlabathi stepped aside'],
  true, '{"tier": 2}'::jsonb
),
(
  'Jacob Khawe', 'jacob-khawe', 'person',
  ARRAY['Jacob Khawe', 'Khawe',
        'Emfuleni mayor', 'mayor Emfuleni'],
  true, '{"tier": 2}'::jsonb
),

-- === PARTY LEADERS (tracked as individuals separate from party) ===
(
  'Songezo Zibi', 'songezo-zibi', 'person',
  ARRAY['Songezo Zibi', 'Zibi',
        'Rise Mzansi', 'SCOPA chairperson',
        'Unite for Change', 'Makashule Gana'],
  true, '{"tier": 2}'::jsonb
),

-- === ACTIONSA / OPERATION DUDULA FIGURES ===
(
  'Xolani Khumalo', 'xolani-khumalo', 'person',
  ARRAY['Xolani Khumalo', 'Khumalo ActionSA',
        'Sizok''thola', 'Sizokthola',
        'Moja Love drug bust', 'ActionSA Ekurhuleni candidate',
        'Windsor East shooting', 'Khumalo court case',
        'Duma Radebe Khumalo'],
  true, '{"tier": 2}'::jsonb
),
(
  'Nhlanhla Lux Dlamini', 'nhlanhla-lux-dlamini', 'person',
  ARRAY['Nhlanhla Lux Dlamini', 'Nhlanhla Lux', 'Lux Dlamini',
        'Operation Dudula founder', 'Dudula founder'],
  true, '{"tier": 2}'::jsonb
),
(
  'Zandile Dabula', 'zandile-dabula', 'person',
  ARRAY['Zandile Dabula', 'Dabula',
        'Operation Dudula leader', 'Dudula leader'],
  true, '{"tier": 2}'::jsonb
),

-- === IMMIGRATION / BORDER ===
(
  'Jacinta Ngobese-Zuma', 'jacinta-ngobese-zuma', 'person',
  ARRAY['Jacinta Ngobese-Zuma', 'Jacinta Ngobese', 'Ngobese-Zuma',
        'March in March', 'March and March',
        'Vuma FM presenter',
        'anti-immigration march founder'],
  true, '{"tier": 2}'::jsonb
),
(
  'Michael Masiapato', 'michael-masiapato', 'person',
  ARRAY['Michael Masiapato', 'Masiapato',
        'BMA commissioner', 'Border Management Authority commissioner',
        'BMA corruption dismissals', 'ports of entry corruption'],
  true, '{"tier": 2}'::jsonb
),

-- === MURDERED / THREATENED FIGURES ===
(
  'Mpho Mafole', 'mpho-mafole', 'person',
  ARRAY['Mpho Mafole', 'Mafole',
        'municipal auditor murdered', 'Ekurhuleni auditor murder',
        'News24 Hunted series', 'Hunted Ekurhuleni'],
  true, '{"tier": 2}'::jsonb
),
(
  'Marius van der Merwe', 'marius-van-der-merwe', 'person',
  ARRAY['Marius van der Merwe', 'Witness D',
        'Madlanga Witness D', 'witness killed commission'],
  true, '{"tier": 2}'::jsonb
),
(
  'Wiandre Pretorius', 'wiandre-pretorius', 'person',
  ARRAY['Wiandre Pretorius', 'Pretorius commission',
        'commission witness death'],
  true, '{"tier": 2}'::jsonb
),

-- === DA FIGURES (tracked as individuals) ===
(
  'Retief Odendaal', 'retief-odendaal', 'person',
  ARRAY['Retief Odendaal', 'Odendaal',
        'DA NMB', 'Nelson Mandela Bay DA candidate',
        'NMB mayor candidate'],
  true, '{"tier": 2}'::jsonb
),

-- === OTHER POLITICAL FIGURES ===
(
  'Fadiel Adams', 'fadiel-adams', 'person',
  ARRAY['Fadiel Adams', 'Adams NCC',
        'National Coloured Congress', 'NCC MP',
        'Adams intel documents'],
  true, '{"tier": 2}'::jsonb
),

-- === RESEARCHERS AND JOURNALISTS ===
(
  'Mary de Haas', 'mary-de-haas', 'person',
  ARRAY['Mary de Haas', 'De Haas',
        'Professor de Haas', 'PKTT letter',
        'political killings researcher'],
  true, '{"tier": 2}'::jsonb
),
(
  'Pieter du Toit', 'pieter-du-toit', 'person',
  ARRAY['Pieter du Toit', 'du Toit News24',
        'News24 investigations', 'press freedom Ekurhuleni'],
  true, '{"tier": 2}'::jsonb
)

ON CONFLICT (slug) DO NOTHING;
