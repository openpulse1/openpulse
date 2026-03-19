-- Batch 2: Additional person entities for standalone tracking.
-- Tier 2, active. ON CONFLICT DO NOTHING for new entries.
-- Updates keywords for herman-mashaba and nasiphi-moya (already exist).

-- Update existing person entities with expanded keywords
UPDATE entities SET keywords = ARRAY[
  'Herman Mashaba', 'Mashaba',
  'ActionSA leader', 'ActionSA Joburg candidate',
  'Black Like Me', 'Mashaba mayor',
  'Mashaba coalition', 'Mashaba privatisation'
] WHERE slug = 'herman-mashaba';

UPDATE entities SET keywords = ARRAY[
  'Nasiphi Moya', 'Moya Tshwane',
  'Tshwane mayor', 'ActionSA Tshwane mayor',
  'Moya HIV council', 'Moya crime raids',
  'Moya Tshwane anti-crime'
] WHERE slug = 'nasiphi-moya';

-- Insert new person entities
INSERT INTO entities (name, slug, type, keywords, active, metadata) VALUES

(
  'Mbuyiseni Ndlozi', 'mbuyiseni-ndlozi', 'person',
  ARRAY['Mbuyiseni Ndlozi', 'Ndlozi', 'Dr Ndlozi',
        'EFF spokesperson', 'EFF parliament Ndlozi'],
  true, '{"tier": 2}'::jsonb
),
(
  'Mmusi Maimane', 'mmusi-maimane', 'person',
  ARRAY['Mmusi Maimane', 'Maimane',
        'BOSA', 'Build One South Africa',
        'Unite for Change Maimane'],
  true, '{"tier": 2}'::jsonb
),
(
  'Vuyiswa Ramokgopa', 'vuyiswa-ramokgopa', 'person',
  ARRAY['Vuyiswa Ramokgopa', 'Ramokgopa ANC',
        'health portfolio committee'],
  true, '{"tier": 2}'::jsonb
),
(
  'Angie Motshekga', 'angie-motshekga', 'person',
  ARRAY['Angie Motshekga', 'Motshekga',
        'Defence Minister', 'minister of defence',
        'SANDF', 'South African National Defence Force'],
  true, '{"tier": 2}'::jsonb
),
(
  'Blade Nzimande', 'blade-nzimande', 'person',
  ARRAY['Blade Nzimande', 'Nzimande',
        'Higher Education Minister', 'SACP secretary general',
        'SACP', 'South African Communist Party'],
  true, '{"tier": 2}'::jsonb
),
(
  'Nkosazana Dlamini-Zuma', 'nkosazana-dlamini-zuma', 'person',
  ARRAY['Nkosazana Dlamini-Zuma', 'Dlamini-Zuma', 'NDZ',
        'ANC NEC Dlamini-Zuma'],
  true, '{"tier": 2}'::jsonb
),
(
  'Lindiwe Sisulu', 'lindiwe-sisulu', 'person',
  ARRAY['Lindiwe Sisulu', 'Sisulu',
        'ANC dissenter Sisulu', 'Sisulu ANC faction'],
  true, '{"tier": 2}'::jsonb
),
(
  'Thulas Nxesi', 'thulas-nxesi', 'person',
  ARRAY['Thulas Nxesi', 'Nxesi',
        'Employment Labour Minister', 'minister of labour'],
  true, '{"tier": 2}'::jsonb
),
(
  'Zizi Kodwa', 'zizi-kodwa', 'person',
  ARRAY['Zizi Kodwa', 'Kodwa',
        'former State Security Minister',
        'Kodwa corruption', 'Kodwa resignation'],
  true, '{"tier": 2}'::jsonb
),
(
  'Pravin Gordhan', 'pravin-gordhan', 'person',
  ARRAY['Pravin Gordhan', 'Gordhan',
        'former Public Enterprises Minister',
        'Gordhan Zondo', 'Gordhan SOE'],
  true, '{"tier": 2}'::jsonb
),
(
  'Thami Ntuli', 'thami-ntuli', 'person',
  ARRAY['Thami Ntuli', 'Ntuli KZN',
        'KZN premier', 'Premier KwaZulu-Natal',
        'KZN ANC premier'],
  true, '{"tier": 2}'::jsonb
),
(
  'Zandile Gumede', 'zandile-gumede', 'person',
  ARRAY['Zandile Gumede', 'Gumede',
        'Durban mayor corruption',
        'eThekwini mayor', 'Gumede trial'],
  true, '{"tier": 2}'::jsonb
),
(
  'Velenkosini Hlabisa', 'velenkosini-hlabisa', 'person',
  ARRAY['Velenkosini Hlabisa', 'Hlabisa',
        'IFP leader', 'IFP president'],
  true, '{"tier": 2}'::jsonb
),
(
  'Kenneth Meshoe', 'kenneth-meshoe', 'person',
  ARRAY['Kenneth Meshoe', 'Meshoe',
        'ACDP leader', 'ACDP president'],
  true, '{"tier": 2}'::jsonb
),
(
  'Bantu Holomisa', 'bantu-holomisa', 'person',
  ARRAY['Bantu Holomisa', 'Holomisa',
        'UDM leader', 'United Democratic Movement leader'],
  true, '{"tier": 2}'::jsonb
),
(
  'John Steenhuisen', 'john-steenhuisen', 'person',
  ARRAY['John Steenhuisen', 'Steenhuisen',
        'DA leader', 'DA federal leader',
        'Leader of the Opposition',
        'Steenhuisen GNU', 'Steenhuisen Zille',
        'Steenhuisen credit card', 'DA capture'],
  true, '{"tier": 2}'::jsonb
),
(
  'Kholeka Gcaleka', 'kholeka-gcaleka', 'person',
  ARRAY['Kholeka Gcaleka', 'Gcaleka',
        'Public Protector', 'Office of the Public Protector'],
  true, '{"tier": 2}'::jsonb
),
(
  'Tsakani Maluleke', 'tsakani-maluleke', 'person',
  ARRAY['Tsakani Maluleke', 'Maluleke',
        'Auditor-General', 'AGSA',
        'audit outcomes', 'clean audit',
        'qualified audit', 'irregular expenditure report'],
  true, '{"tier": 2}'::jsonb
),
(
  'Sibonelo Cele', 'sibonelo-cele', 'person',
  ARRAY['Sibonelo Cele', 'Cele KZN',
        'KZN ANC', 'ANC KZN chair'],
  true, '{"tier": 2}'::jsonb
),
(
  'Veronica Mente', 'veronica-mente', 'person',
  ARRAY['Veronica Mente', 'Mente EFF',
        'EFF Public Works', 'portfolio committee public works'],
  true, '{"tier": 2}'::jsonb
),
(
  'Naledi Pandor', 'naledi-pandor', 'person',
  ARRAY['Naledi Pandor', 'Pandor',
        'former International Relations Minister',
        'Pandor ANC', 'Pandor foreign policy'],
  true, '{"tier": 2}'::jsonb
),
(
  'Solly Msimanga', 'solly-msimanga', 'person',
  ARRAY['Solly Msimanga', 'Msimanga',
        'DA Gauteng leader', 'Gauteng DA',
        'Msimanga 2026', 'DA Gauteng premier candidate'],
  true, '{"tier": 2}'::jsonb
),
(
  'Geordin Hill-Lewis', 'geordin-hill-lewis', 'person',
  ARRAY['Geordin Hill-Lewis', 'Hill-Lewis',
        'Cape Town mayor', 'mayor Cape Town',
        'City of Cape Town'],
  true, '{"tier": 2}'::jsonb
),
(
  'Alan Winde', 'alan-winde', 'person',
  ARRAY['Alan Winde', 'Winde',
        'Western Cape premier', 'Premier Western Cape',
        'Western Cape DA'],
  true, '{"tier": 2}'::jsonb
),
(
  'Gavin Watson', 'gavin-watson', 'person',
  ARRAY['Gavin Watson', 'Bosasa', 'African Global Operations'],
  true, '{"tier": 2}'::jsonb
),
(
  'Mondli Gungubele', 'mondli-gungubele', 'person',
  ARRAY['Mondli Gungubele', 'Gungubele',
        'ANC spokesperson', 'ANC parliamentary spokesperson'],
  true, '{"tier": 2}'::jsonb
),
(
  'Cilliers Brink', 'cilliers-brink', 'person',
  ARRAY['Cilliers Brink', 'Brink Tshwane',
        'DA Tshwane', 'Tshwane DA caucus',
        'former Tshwane mayor'],
  true, '{"tier": 2}'::jsonb
),
(
  'Loyiso Masuku', 'loyiso-masuku', 'person',
  ARRAY['Loyiso Masuku', 'Masuku',
        'ANC Joburg mayoral candidate',
        'Masuku Joburg'],
  true, '{"tier": 2}'::jsonb
),
(
  'Kabelo Gwamanda', 'kabelo-gwamanda', 'person',
  ARRAY['Kabelo Gwamanda', 'Gwamanda',
        'former Joburg mayor', 'Al Jama-ah Joburg'],
  true, '{"tier": 2}'::jsonb
),
(
  'Mpho Phalatse', 'mpho-phalatse', 'person',
  ARRAY['Mpho Phalatse', 'Phalatse',
        'former DA Joburg mayor',
        'Phalatse Joburg 2026'],
  true, '{"tier": 2}'::jsonb
),
(
  'Gary van Niekerk', 'gary-van-niekerk', 'person',
  ARRAY['Gary van Niekerk', 'Van Niekerk NMB',
        'Northern Alliance NMB',
        'Nelson Mandela Bay interim mayor'],
  true, '{"tier": 2}'::jsonb
),
(
  'Eugene Johnson', 'eugene-johnson', 'person',
  ARRAY['Eugene Johnson', 'Johnson NMB',
        'ANC Nelson Mandela Bay',
        'NMB ANC mayor'],
  true, '{"tier": 2}'::jsonb
),
(
  'Jacob Mamabolo', 'jacob-mamabolo', 'person',
  ARRAY['Jacob Mamabolo', 'Mamabolo',
        'Gauteng COGTA MEC',
        'MEC cooperative governance Gauteng',
        'Emfuleni intervention'],
  true, '{"tier": 2}'::jsonb
),
(
  'Maubane Mahlare', 'maubane-mahlare', 'person',
  ARRAY['Maubane Mahlare', 'Mahlare',
        'Rand Water MD', 'Rand Water managing director',
        'Emfuleni SPV', 'Emfuleni takeover'],
  true, '{"tier": 2}'::jsonb
)

ON CONFLICT (slug) DO NOTHING;
