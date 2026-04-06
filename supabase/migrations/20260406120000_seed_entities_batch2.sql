-- Batch 3: Additional person and organisation entities.
-- Tier 2, active. ON CONFLICT (slug) DO NOTHING skips duplicates.
-- Organisations use 'political_party' type (closest enum match).

INSERT INTO entities (name, slug, type, keywords, active, metadata) VALUES

-- === PERSONS: ANC / ALLIANCE LEADERS ===
(
  'Julius Malema', 'julius-malema', 'person',
  ARRAY['Julius Malema', 'Malema',
        'EFF leader', 'CIC Malema',
        'Commander in Chief', 'EFF president',
        'Malema corruption', 'Malema VBS'],
  true, '{"tier": 2}'::jsonb
),
(
  'Floyd Shivambu', 'floyd-shivambu', 'person',
  ARRAY['Floyd Shivambu', 'Shivambu',
        'MK Party secretary general', 'MK SG',
        'former EFF deputy president',
        'Shivambu VBS', 'Shivambu defection'],
  true, '{"tier": 2}'::jsonb
),
(
  'Khumbudzo Ntshavheni', 'khumbudzo-ntshavheni', 'person',
  ARRAY['Khumbudzo Ntshavheni', 'Ntshavheni',
        'Minister in the Presidency',
        'acting president', 'Government spokesperson',
        'Ntshavheni communications'],
  true, '{"tier": 2}'::jsonb
),
(
  'Gwede Mantashe', 'gwede-mantashe', 'person',
  ARRAY['Gwede Mantashe', 'Mantashe',
        'ANC national chairperson', 'ANC chair',
        'Mineral Resources Minister',
        'Mantashe mining', 'Mantashe energy'],
  true, '{"tier": 2}'::jsonb
),
(
  'Fikile Mbalula', 'fikile-mbalula', 'person',
  ARRAY['Fikile Mbalula', 'Mbalula', 'Mbaks',
        'ANC secretary general', 'ANC SG',
        'Mbalula transport', 'Mbalula Twitter'],
  true, '{"tier": 2}'::jsonb
),
(
  'Nomvula Mokonyane', 'nomvula-mokonyane', 'person',
  ARRAY['Nomvula Mokonyane', 'Mokonyane',
        'ANC deputy secretary general',
        'Mokonyane Bosasa', 'Mokonyane Zondo'],
  true, '{"tier": 2}'::jsonb
),
(
  'Paul Mashatile', 'paul-mashatile', 'person',
  ARRAY['Paul Mashatile', 'Mashatile',
        'Deputy President', 'deputy president SA',
        'Mashatile ANC treasurer',
        'Mashatile property', 'Mashatile lifestyle audit'],
  true, '{"tier": 2}'::jsonb
),
(
  'Ronald Lamola', 'ronald-lamola', 'person',
  ARRAY['Ronald Lamola', 'Lamola',
        'Minister of International Relations',
        'DIRCO minister', 'Lamola ICJ',
        'Lamola foreign affairs', 'Lamola ANC NEC'],
  true, '{"tier": 2}'::jsonb
),

-- === PERSONS: DA LEADERSHIP ===
(
  'Pieter Groenewald', 'pieter-groenewald', 'person',
  ARRAY['Pieter Groenewald', 'Groenewald',
        'FF+ leader', 'Freedom Front Plus leader',
        'Groenewald GNU', 'Groenewald minority rights'],
  true, '{"tier": 2}'::jsonb
),
(
  'Gayton McKenzie', 'gayton-mckenzie', 'person',
  ARRAY['Gayton McKenzie', 'McKenzie',
        'PA leader', 'Patriotic Alliance leader',
        'Sports minister', 'McKenzie GNU',
        'McKenzie Joburg', 'McKenzie immigration'],
  true, '{"tier": 2}'::jsonb
),
(
  'Tertius Simmers', 'tertius-simmers', 'person',
  ARRAY['Tertius Simmers', 'Simmers',
        'DA Western Cape', 'MEC Human Settlements',
        'Simmers housing'],
  true, '{"tier": 2}'::jsonb
),
(
  'Mireille Wenger', 'mireille-wenger', 'person',
  ARRAY['Mireille Wenger', 'Wenger DA',
        'DA MP', 'Wenger portfolio committee'],
  true, '{"tier": 2}'::jsonb
),
(
  'George Michalakis', 'george-michalakis', 'person',
  ARRAY['George Michalakis', 'Michalakis',
        'DA NCOP', 'DA Free State',
        'Michalakis parliament'],
  true, '{"tier": 2}'::jsonb
),
(
  'Babalo Madikizela', 'babalo-madikizela', 'person',
  ARRAY['Babalo Madikizela', 'Madikizela',
        'DA Western Cape', 'Madikizela transport',
        'Madikizela qualifications'],
  true, '{"tier": 2}'::jsonb
),
(
  'Nicholas Nyati', 'nicholas-nyati', 'person',
  ARRAY['Nicholas Nyati', 'Nyati',
        'DA Mpumalanga', 'Nyati DA'],
  true, '{"tier": 2}'::jsonb
),
(
  'Dianne Kohler Barnard', 'dianne-kohler-barnard', 'person',
  ARRAY['Dianne Kohler Barnard', 'Kohler Barnard',
        'DA MP', 'Kohler Barnard police',
        'Kohler Barnard oversight'],
  true, '{"tier": 2}'::jsonb
),
(
  'Chris Pappas', 'chris-pappas', 'person',
  ARRAY['Chris Pappas', 'Pappas',
        'uMngeni mayor', 'DA uMngeni',
        'Pappas Midlands', 'KZN DA local government'],
  true, '{"tier": 2}'::jsonb
),

-- === PERSONS: MK PARTY / ZUMA FACTION ===
(
  'Bongani Baloyi', 'bongani-baloyi', 'person',
  ARRAY['Bongani Baloyi', 'Baloyi',
        'ActionSA Midvaal', 'former Midvaal mayor',
        'Baloyi DA'],
  true, '{"tier": 2}'::jsonb
),
(
  'Jacob Zuma', 'jacob-zuma', 'person',
  ARRAY['Jacob Zuma', 'Zuma', 'JZ',
        'former president Zuma', 'Msholozi', 'uBaba',
        'Nkandla', 'Zuma MK Party',
        'Zuma corruption trial', 'Zuma Stalingrad'],
  true, '{"tier": 2}'::jsonb
),
(
  'Carl Niehaus', 'carl-niehaus', 'person',
  ARRAY['Carl Niehaus', 'Niehaus',
        'MK Party spokesperson', 'MKMVA',
        'Niehaus Zuma', 'Niehaus radical'],
  true, '{"tier": 2}'::jsonb
),
(
  'Duduzane Zuma', 'duduzane-zuma', 'person',
  ARRAY['Duduzane Zuma', 'Duduzane',
        'Zuma son', 'Duduzane business',
        'Gupta Duduzane', 'Duduzane politics'],
  true, '{"tier": 2}'::jsonb
),

-- === PERSONS: PROVINCIAL PREMIERS AND MECs ===
(
  'Kholofelo Morodi', 'kholofelo-morodi', 'person',
  ARRAY['Kholofelo Morodi', 'Morodi',
        'ANC Limpopo', 'Morodi provincial',
        'Limpopo ANC chair'],
  true, '{"tier": 2}'::jsonb
),
(
  'Eugene Modise', 'eugene-modise', 'person',
  ARRAY['Eugene Modise', 'Modise',
        'North West ANC', 'Modise premier',
        'North West provincial government'],
  true, '{"tier": 2}'::jsonb
),
(
  'Oscar Mabuyane', 'oscar-mabuyane', 'person',
  ARRAY['Oscar Mabuyane', 'Mabuyane',
        'Eastern Cape premier', 'Premier Eastern Cape',
        'ANC Eastern Cape', 'Mabuyane corruption'],
  true, '{"tier": 2}'::jsonb
),
(
  'Mlungisi Mvoko', 'mlungisi-mvoko', 'person',
  ARRAY['Mlungisi Mvoko', 'Mvoko',
        'Eastern Cape MEC', 'Mvoko provincial',
        'ANC Eastern Cape leader'],
  true, '{"tier": 2}'::jsonb
),
(
  'Xolile Nqatha', 'xolile-nqatha', 'person',
  ARRAY['Xolile Nqatha', 'Nqatha',
        'Eastern Cape ANC', 'Nqatha provincial secretary',
        'ANC Eastern Cape secretary'],
  true, '{"tier": 2}'::jsonb
),
(
  'Sinawo Thambo', 'sinawo-thambo', 'person',
  ARRAY['Sinawo Thambo', 'Thambo',
        'ANC spokesperson', 'Thambo ANC comms',
        'ANC national spokesperson'],
  true, '{"tier": 2}'::jsonb
),
(
  'Phophi Ramathuba', 'phophi-ramathuba', 'person',
  ARRAY['Phophi Ramathuba', 'Ramathuba',
        'Limpopo MEC Health', 'Ramathuba health',
        'Ramathuba foreigners', 'Limpopo health MEC'],
  true, '{"tier": 2}'::jsonb
),
(
  'Cassel Mathale', 'cassel-mathale', 'person',
  ARRAY['Cassel Mathale', 'Mathale',
        'former Limpopo premier', 'Limpopo ANC',
        'Mathale faction'],
  true, '{"tier": 2}'::jsonb
),
(
  'Zamani Saul', 'zamani-saul', 'person',
  ARRAY['Zamani Saul', 'Saul',
        'Northern Cape premier', 'Premier Northern Cape',
        'ANC Northern Cape'],
  true, '{"tier": 2}'::jsonb
),

-- === PERSONS: LABOUR AND CIVIL SOCIETY ===
(
  'Zwelinzima Vavi', 'zwelinzima-vavi', 'person',
  ARRAY['Zwelinzima Vavi', 'Vavi',
        'SAFTU general secretary', 'SAFTU SG',
        'former COSATU general secretary',
        'Vavi labour', 'Vavi strike'],
  true, '{"tier": 2}'::jsonb
),
(
  'Solly Mapaila', 'solly-mapaila', 'person',
  ARRAY['Solly Mapaila', 'Mapaila',
        'SACP general secretary', 'SACP SG',
        'Mapaila ANC alliance', 'Mapaila nationalisation'],
  true, '{"tier": 2}'::jsonb
),

-- === PERSONS: CRIMINAL JUSTICE ===
(
  'Robert McBride', 'robert-mcbride', 'person',
  ARRAY['Robert McBride', 'McBride',
        'former IPID head', 'McBride IPID',
        'McBride Magoo Bar', 'McBride police oversight'],
  true, '{"tier": 2}'::jsonb
),
(
  'Shamila Batohi', 'shamila-batohi', 'person',
  ARRAY['Shamila Batohi', 'Batohi',
        'National Director of Public Prosecutions', 'NDPP',
        'NPA head', 'Batohi NPA',
        'Batohi prosecution'],
  true, '{"tier": 2}'::jsonb
),

-- === PERSONS: COMMISSION AND INVESTIGATION FIGURES ===
(
  'Hartley Ngoato', 'hartley-ngoato', 'person',
  ARRAY['Hartley Ngoato', 'Ngoato',
        'Ngoato commission', 'Ngoato evidence'],
  true, '{"tier": 2}'::jsonb
),
(
  'Imogen Mashazi', 'imogen-mashazi', 'person',
  ARRAY['Imogen Mashazi', 'Mashazi',
        'Mashazi commission', 'Mashazi testimony'],
  true, '{"tier": 2}'::jsonb
),
(
  'Hilda Sinthumule', 'hilda-sinthumule', 'person',
  ARRAY['Hilda Sinthumule', 'Sinthumule',
        'Sinthumule commission', 'Sinthumule testimony'],
  true, '{"tier": 2}'::jsonb
),
(
  'Kelebogile Thepa', 'kelebogile-thepa', 'person',
  ARRAY['Kelebogile Thepa', 'Thepa',
        'Thepa commission', 'Thepa testimony'],
  true, '{"tier": 2}'::jsonb
),
(
  'Xolani Nciza', 'xolani-nciza', 'person',
  ARRAY['Xolani Nciza', 'Nciza',
        'Nciza commission', 'Nciza testimony'],
  true, '{"tier": 2}'::jsonb
),
(
  'Isaac Mapiyeye', 'isaac-mapiyeye', 'person',
  ARRAY['Isaac Mapiyeye', 'Mapiyeye',
        'Mapiyeye commission', 'Mapiyeye testimony'],
  true, '{"tier": 2}'::jsonb
),
(
  'George Raftopoulos', 'george-raftopoulos', 'person',
  ARRAY['George Raftopoulos', 'Raftopoulos',
        'Raftopoulos commission', 'Raftopoulos testimony'],
  true, '{"tier": 2}'::jsonb
),
(
  'Misha Patel', 'misha-patel', 'person',
  ARRAY['Misha Patel', 'Patel commission',
        'Patel testimony'],
  true, '{"tier": 2}'::jsonb
),
(
  'Linda Gxasheka', 'linda-gxasheka', 'person',
  ARRAY['Linda Gxasheka', 'Gxasheka',
        'Gxasheka commission', 'Gxasheka testimony'],
  true, '{"tier": 2}'::jsonb
),
(
  'Bafana Twala', 'bafana-twala', 'person',
  ARRAY['Bafana Twala', 'Twala',
        'Twala commission', 'Twala testimony'],
  true, '{"tier": 2}'::jsonb
),
(
  'Aiden McKenzie', 'aiden-mckenzie', 'person',
  ARRAY['Aiden McKenzie', 'Aiden McKenzie commission',
        'McKenzie commission testimony'],
  true, '{"tier": 2}'::jsonb
),
(
  'Kershia Leigh Stols', 'kershia-leigh-stols', 'person',
  ARRAY['Kershia Leigh Stols', 'Stols',
        'Stols commission', 'Stols testimony'],
  true, '{"tier": 2}'::jsonb
),
(
  'Etienne van der Walt', 'etienne-van-der-walt', 'person',
  ARRAY['Etienne van der Walt', 'Van der Walt',
        'Van der Walt commission', 'Van der Walt testimony'],
  true, '{"tier": 2}'::jsonb
),
(
  'Katiso Molefe', 'katiso-molefe', 'person',
  ARRAY['Katiso Molefe', 'Molefe',
        'Molefe commission', 'Molefe testimony'],
  true, '{"tier": 2}'::jsonb
),
(
  'Tania Campbell', 'tania-campbell', 'person',
  ARRAY['Tania Campbell', 'Campbell Ekurhuleni',
        'DA Ekurhuleni', 'former Ekurhuleni mayor',
        'Campbell metro police'],
  true, '{"tier": 2}'::jsonb
),
(
  'Francinah Vuma', 'francinah-vuma', 'person',
  ARRAY['Francinah Vuma', 'Vuma',
        'Vuma commission', 'Vuma testimony'],
  true, '{"tier": 2}'::jsonb
),
(
  'Sarah-Jane Trent', 'sarah-jane-trent', 'person',
  ARRAY['Sarah-Jane Trent', 'Trent',
        'Trent commission', 'Trent testimony'],
  true, '{"tier": 2}'::jsonb
),
(
  'Molatlhwa Mashuga', 'molatlhwa-mashuga', 'person',
  ARRAY['Molatlhwa Mashuga', 'Mashuga',
        'Mashuga commission', 'Mashuga testimony'],
  true, '{"tier": 2}'::jsonb
),
(
  'Tebello Mosikili', 'tebello-mosikili', 'person',
  ARRAY['Tebello Mosikili', 'Mosikili',
        'Mosikili commission', 'Mosikili testimony'],
  true, '{"tier": 2}'::jsonb
),
(
  'Cedric Nkabinde', 'cedric-nkabinde', 'person',
  ARRAY['Cedric Nkabinde', 'Nkabinde',
        'Nkabinde commission', 'Nkabinde testimony'],
  true, '{"tier": 2}'::jsonb
),
(
  'Puleng Dimpane', 'puleng-dimpane', 'person',
  ARRAY['Puleng Dimpane', 'Dimpane',
        'Dimpane commission', 'Dimpane testimony'],
  true, '{"tier": 2}'::jsonb
),
(
  'Molefe Fani', 'molefe-fani', 'person',
  ARRAY['Molefe Fani', 'Fani',
        'Fani commission', 'Fani testimony'],
  true, '{"tier": 2}'::jsonb
),

-- === ORGANISATIONS (type: political_party — closest enum match) ===
(
  'SACP', 'sacp', 'political_party',
  ARRAY['SACP', 'South African Communist Party',
        'Communist Party', 'Tripartite Alliance SACP',
        'SACP congress', 'SACP central committee',
        'red flag SACP'],
  true, '{"tier": 2}'::jsonb
),
(
  'COSATU', 'cosatu', 'political_party',
  ARRAY['COSATU', 'Congress of South African Trade Unions',
        'COSATU strike', 'COSATU federation',
        'Tripartite Alliance COSATU',
        'COSATU congress', 'Zingiswa Losi'],
  true, '{"tier": 2}'::jsonb
),
(
  'SAFTU', 'saftu', 'political_party',
  ARRAY['SAFTU', 'South African Federation of Trade Unions',
        'SAFTU strike', 'SAFTU Vavi',
        'SAFTU march', 'SAFTU congress'],
  true, '{"tier": 2}'::jsonb
),
(
  'IPID', 'ipid', 'political_party',
  ARRAY['IPID', 'Independent Police Investigative Directorate',
        'IPID investigation', 'IPID police oversight',
        'IPID report', 'police watchdog'],
  true, '{"tier": 2}'::jsonb
),
(
  'NPA', 'npa', 'political_party',
  ARRAY['NPA', 'National Prosecuting Authority',
        'NPA prosecution', 'NPA head',
        'NPA docket', 'NPA decline to prosecute',
        'NDPP', 'prosecuting authority'],
  true, '{"tier": 2}'::jsonb
),
(
  'Hawks', 'hawks', 'political_party',
  ARRAY['Hawks', 'Directorate for Priority Crime Investigation',
        'DPCI', 'Hawks investigation', 'Hawks arrest',
        'Hawks raid', 'Hawks organised crime'],
  true, '{"tier": 2}'::jsonb
),
(
  'ANC Youth League', 'anc-youth-league', 'political_party',
  ARRAY['ANC Youth League', 'ANCYL',
        'Youth League', 'ANCYL president',
        'ANCYL congress', 'ANCYL statement'],
  true, '{"tier": 2}'::jsonb
),
(
  'ANC Women''s League', 'anc-womens-league', 'political_party',
  ARRAY['ANC Women''s League', 'ANCWL',
        'Women''s League', 'ANCWL president',
        'ANCWL congress', 'ANCWL statement'],
  true, '{"tier": 2}'::jsonb
),
(
  'EFF Student Command', 'eff-student-command', 'political_party',
  ARRAY['EFF Student Command', 'EFFSC',
        'Student Command', 'EFFSC protest',
        'EFFSC campus', 'EFFSC university'],
  true, '{"tier": 2}'::jsonb
),
(
  'Operation Dudula', 'operation-dudula', 'political_party',
  ARRAY['Operation Dudula', 'Dudula',
        'Dudula movement', 'Dudula march',
        'Dudula anti-foreigner', 'Dudula xenophobia',
        'Dudula Alexandra', 'Dudula Soweto'],
  true, '{"tier": 2}'::jsonb
)

ON CONFLICT (slug) DO NOTHING;
