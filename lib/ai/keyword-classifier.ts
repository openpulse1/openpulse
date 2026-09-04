import type { SupabaseClient } from '@supabase/supabase-js';
import type { Entity, EntityMention, Article } from '@/types';
import { tagProvinces } from '@/lib/geo/tagger';

export const KEYWORD_CONFIDENCE = 0.3;
const BATCH_SIZE = 50;

// ============================================================
// ENTITY_KEYWORDS — canonical reference for DB entity keywords.
// The classifier uses entity.keywords loaded from the database.
// This constant defines what should be in the DB and is used
// by migrations to sync expanded keyword arrays.
// ============================================================

export const ENTITY_KEYWORDS: Record<string, string[]> = {

  // ============================================================
  // PARTIES (existing entities — expand keyword arrays)
  // ============================================================

  "ANC": [
    "ANC", "African National Congress", "Luthuli House",
    "ANC NEC", "ANC national executive",
    "ANC national executive committee",
    "ANC NEC member",
    "ANC regional chair", "ANC Joburg region", "ANC Johannesburg region",
    "ANC anti-GNU faction", "ANC EFF alignment",
    "ANC provincial conference", "ANC step aside",
    "ANC integrity commission", "ANC recall",
    "cadre deployment", "deployment committee",
    "ANC secretary general", "ANC SG",
    "ANC caucus", "ANC MP", "ANC manifesto",
    "ANC candidate", "ANC coalition", "ANC congress",
    "ANC conference", "ANC branch", "ANC region",
    "ANC Gauteng", "ANC KwaZulu", "ANC KZN",
    "ANC Western Cape", "ANC Free State",
    "ANC Limpopo", "ANC Mpumalanga", "ANC North West",
    "ANC Northern Cape",
    "Lesufi", "Panyaza Lesufi", "Panyaza Lesufi ANC",
    "Thami Ntuli", "KZN premier",
    "Jacob Mamabolo", "Gauteng COGTA",
    "Balaclava faction",
    "Mdumiseni Ntuli", "Khusela Diko", "Xola Nqola",
    "Fikile Mbalula", "Mbalula",
    "Gwede Mantashe", "Paul Mashatile",
    "ANC Tshwane", "ANC Ekurhuleni", "ANC Joburg",
    "ANC Nelson Mandela Bay", "ANC Eastern Cape",
  ],

  "DA": [
    "Democratic Alliance",
    "DA leader", "DA caucus", "DA MP",
    "DA candidate", "DA councillor", "DA coalition",
    "DA congress", "DA manifesto",
    "Steenhuisen", "John Steenhuisen",
    "Helen Zille",
    "Msimanga", "Solly Msimanga",
    "Hill-Lewis", "Geordin Hill-Lewis",
    "Winde", "Alan Winde",
    "Ian Cameron",
    "Breytenbach", "Glynnis Breytenbach",
    "Kohler Barnard", "Dianne Kohler Barnard",
    "Schickerling", "Lisa Schickerling",
    "Whitfield", "Andrew Whitfield",
    "Nyati", "Nicholas Nyati",
    "Cilliers Brink",
    "Phalatse", "Mpho Phalatse",
    "Echeozonjo", "Belinda Echeozonjo",
    "Odendaal", "Retief Odendaal",
    "Nqaba Bhanga",
    "Yusuf Cassim",
    "DA FLC", "DA Federal Legal Commission",
    "DA credit card", "DA disciplinary",
    "DA Joburg", "DA Tshwane",
    "DA Western Cape", "DA Gauteng", "DA KZN",
    "DA Eastern Cape", "Cape Town mayor",
    "DA leadership race", "DA federal council",
  ],

  "EFF": [
    "EFF", "Economic Freedom Fighters",
    "Malema", "Julius Malema",
    "Shivambu", "Floyd Shivambu",
    "Mathys", "Leigh-Ann Mathys",
    "Dunga", "Nkululeko Dunga",
    "EFF Gauteng", "EFF KZN",
    "EFF metro", "EFF coalition",
    "EFF Phala Phala", "EFF picket",
    "red berets", "Commander in Chief",
  ],

  "MK Party": [
    "MK Party", "MK", "uMkhonto weSizwe Party",
    "Zuma", "Jacob Zuma",
    "Nomvalo", "Sibonelo Nomvalo",
    "Skosana", "David Skosana",
    "Shongwe", "Crossby Vusi Shongwe",
    "Mncwango", "Bongani Mncwango",
    "MK secretary general", "MK SG",
    "MK restructuring", "MK internal",
    "Solomon Mahlangu", "MK commemoration",
  ],

  "ActionSA": [
    "ActionSA", "Action SA",
    "Mashaba", "Herman Mashaba",
    "Beaumont", "Michael Beaumont",
    "James", "Dereleen James",
    "Moya", "Nasiphi Moya",
    "Khumalo", "Xolani Khumalo",
    "Sizok'thola", "Sizokthola",
    "Ngobeni", "Funzi Ngobeni", "Lerato Ngobeni",
    "Siti", "Gavin Siti",
    "Radebe", "Duma Radebe",
    "ActionSA Tshwane", "ActionSA Ekurhuleni",
    "ActionSA Joburg", "ActionSA KZN",
    "Moja Love drug bust", "Windsor East shooting",
  ],

  "PA": [
    "Patriotic Alliance", "PA",
    "Gayton McKenzie", "McKenzie",
    "Kunene", "Kenny Kunene",
    "PA Joburg", "PA coalition",
    "PA GNU withdrawal", "PA sports minister",
    "Pothole Alliance",
  ],

  "IFP": [
    "IFP", "Inkatha Freedom Party",
    "Mncwango", "Albert Mncwango",
    "Velenkosini Hlabisa", "Hlabisa",
    "IFP KZN", "IFP coalition",
  ],

  "ATM": [
    "ATM", "African Transformation Movement",
    "John Senona", "Senona",
    "ATM Ekurhuleni", "ATM speaker",
  ],

  "NFP": ["NFP", "National Freedom Party"],

  "UDM": ["UDM", "United Democratic Movement", "Bantu Holomisa", "Holomisa"],

  "COPE": [
    "COPE", "Congress of the People",
    "Teboho Loate", "Mosiuoa Lekota",
    "Terror Lekota", "Mbhazima Shilowa",
    "Lekota death", "COPE founder",
  ],

  "Rise Mzansi": [
    "Rise Mzansi", "RISE",
    "Zibi", "Songezo Zibi",
    "Makashule Gana", "Gana",
    "SCOPA", "Standing Committee on Public Accounts",
    "Unite for Change",
    "Rebecca Oppenheimer donor",
  ],

  "BOSA": ["BOSA", "Build One South Africa", "Mmusi Maimane", "Maimane"],

  "GOOD Party": ["GOOD Party", "GOOD", "Patricia de Lille", "De Lille"],

  "ACDP": ["ACDP", "African Christian Democratic Party", "Kenneth Meshoe", "Meshoe"],

  "FF+": ["FF+", "Freedom Front Plus", "Wouter Wessels", "Wessels", "Pieter Groenewald"],

  // ============================================================
  // NEW PARTY ENTITIES
  // ============================================================

  "Afrika Mayibuye Movement": [
    "Afrika Mayibuye Movement", "AMM", "Mayibuye", "Mayibuye Afrika",
    "Floyd Shivambu", "Shivambu AMM",
    "Shivambu MK expelled", "Shivambu EFF departure",
    "Shepherd Bushiri Malawi", "Shivambu Bushiri",
    "VBS Shivambu", "Brian Shivambu", "Sgameka",
    "Nolubabalo Mcinga",
    "Bongani Mncwango MK",
    "Mayibuye convention", "Mayibuye 2026",
  ],

  "Abantu Integrity Movement": [
    "Abantu Integrity Movement", "Khusta Jack", "Mkhuseli Jack",
  ],

  "Northern Alliance NMB": [
    "Northern Alliance", "Gary van Niekerk", "Van Niekerk NMB",
  ],

  // ============================================================
  // KEY POLITICAL INDIVIDUALS (standalone entity tracking)
  // ============================================================

  "Cyril Ramaphosa": [
    "Ramaphosa", "Cyril Ramaphosa",
    "the President", "presidency",
    "SONA", "state of the nation",
    "Operation Vulindlela",
    "Ramaphosa GNU", "Ramaphosa Madlanga",
    "Ramaphosa extension commission",
  ],

  "Nhlanhla Mkhwanazi": [
    "Nhlanhla Mkhwanazi", "Mkhwanazi",
    "KZN police commissioner", "KZN commissioner",
    "July 6 press conference", "July 6 allegations",
    "Mkhwanazi allegations", "Mkhwanazi cartel",
    "PKTT", "political killings task team",
    "kzn commissioner", "ad hoc committee mkhwanazi",
  ],

  "Fannie Masemola": [
    "Fannie Masemola", "Masemola",
    "national police commissioner", "national commissioner SAPS",
  ],

  "Senzo Mchunu": [
    "Senzo Mchunu", "Mchunu",
    "suspended police minister", "former police minister Mchunu",
    "Mchunu Medicare24", "Mchunu Matlala",
    "police minister mchunu", "pktt disbandment",
  ],

  "Firoz Cachalia": [
    "Firoz Cachalia", "Cachalia",
    "acting police minister", "minister of police Cachalia",
    "Cachalia SAPS task team",
  ],

  "Shadrack Sibiya": [
    "Shadrack Sibiya", "Sibiya",
    "suspended deputy national commissioner",
    "Crime Detection Sibiya", "Sibiya Medicare24",
    "Sibiya Matlala", "Sibiya PKTT",
  ],

  "Vusimuzi Matlala": [
    "Vusimuzi Matlala", "Cat Matlala", "Matlala",
    "Medicare24", "R360 million SAPS tender",
    "R360m tender", "Medicare24 tender",
    "Matlala cartel", "Matlala Ekurhuleni",
    "Matlala CAT Security", "CAT Security",
    "Matlala attempted murder", "Matlala WhatsApp",
    "Matlala Mogotsi", "Matlala Carrim",
  ],

  "Brown Mogotsi": [
    "Brown Mogotsi", "Mogotsi",
    "Mogotsi contempt", "Mogotsi medical certificate",
    "Mogotsi commission", "Mogotsi Matlala",
    "Mogotsi Mchunu", "Mogotsi Carrim",
    "Mogotsi Foundation", "Mogotsi North West tender",
    "Mogotsi Maumela",
  ],

  "Suliman Carrim": [
    "Suliman Carrim", "Suleiman Carrim", "Carrim",
    "Carrim Medicare24", "Carrim Matlala",
    "Carrim WhatsApp", "Carrim investment",
    "Suliman Carrim Investment Holdings",
    "Fusion Tactical Group",
    "Ngaka Modiri Molema ANC", "Ngaka Modiri Molema",
    "Carrim Mogotsi", "Carrim Mchunu",
    "Ziggy Carrim", "Tamiez Carrim",
    "Hangwani Maumela Carrim",
  ],

  "Hangwani Maumela": [
    "Hangwani Maumela", "Morgan Maumela", "Maumela",
    "Tembisa Hospital syndicate", "Tembisa looting",
    "R2.3 billion Tembisa", "SIU Maumela",
    "MHR Maumela Family Trust",
    "Maumela Bantry Bay", "Maumela Pagani",
    "Maumela Ramaphosa nephew", "Hope Mudau",
    "Maumela CAT Security", "Aloo Construction",
    "VHY 458 Security", "Maumela NPA dossier",
    "SIU Black Pepper", "Maumela Sandton mansion",
  ],

  "Paul O'Sullivan": [
    "Paul O'Sullivan", "O'Sullivan",
    "forensic investigator O'Sullivan",
    "O'Sullivan SAPS", "O'Sullivan IPID",
    "O'Sullivan Mkhwanazi", "O'Sullivan defamation",
    "O'Sullivan ad hoc committee",
    "O'Sullivan walked out",
  ],

  "Dion George": [
    "Dion George", "George DA",
    "Forestry Fisheries Environment minister",
    "Willie Aucamp", "Aucamp minister",
    "DA resignation George",
    "captive lion hunting DA",
    "DA credit card Steenhuisen",
    "DA FLC George", "COP30 South Africa",
    "illicit wildlife trafficking DA",
  ],

  "Panyaza Lesufi": [
    "Panyaza Lesufi", "Lesufi",
    "Gauteng premier", "premier Gauteng",
    "Lesufi SACP", "Lesufi ANC",
  ],

  "Thabo Mbeki": [
    "Thabo Mbeki", "Mbeki",
    "former president Mbeki",
    "Mbeki ANC international", "Mbeki SADC",
  ],

  "Kgosientsho Ramokgopa": [
    "Kgosientsho Ramokgopa", "Sputla Ramokgopa", "Ramokgopa", "Sputla",
    "electricity minister", "minister of electricity",
    "IRP 2025", "Integrated Resource Plan",
    "NTCOSA", "National Transmission Company",
    "Eskom unbundling", "wholesale electricity market",
    "energy availability factor", "load shedding end",
  ],

  "Aaron Motsoaledi": [
    "Aaron Motsoaledi", "Motsoaledi",
    "minister of health", "NHI",
    "National Health Insurance",
    "Motsoaledi NHI", "public healthcare SA",
  ],

  "Leon Schreiber": [
    "Leon Schreiber", "Schreiber",
    "Home Affairs minister", "minister of home affairs",
    "ETA Home Affairs", "electronic travel authorisation",
    "Schreiber immigration reform",
  ],

  "Songezo Zibi": [
    "Songezo Zibi", "Zibi",
    "Rise Mzansi", "SCOPA chairperson",
    "Unite for Change", "Makashule Gana",
  ],

  "Jacinta Ngobese-Zuma": [
    "Jacinta Ngobese-Zuma", "Jacinta Ngobese", "Ngobese-Zuma",
    "March in March", "March and March",
    "Vuma FM presenter",
    "anti-immigration march founder",
  ],

  "Michael Masiapato": [
    "Michael Masiapato", "Masiapato",
    "BMA commissioner", "Border Management Authority commissioner",
    "BMA corruption dismissals", "ports of entry corruption",
  ],

  "Nkosindiphile Xhakaza": [
    "Nkosindiphile Xhakaza", "Nkosiphindile Xhakaza", "Xhakaza",
    "Ekurhuleni mayor", "mayor Ekurhuleni",
    "Xhakaza News24 interdict", "Xhakaza gag order",
    "Mpho Mafole murder", "Bongani Mfito",
  ],

  "Dada Morero": [
    "Dada Morero", "Morero",
    "Joburg mayor", "mayor Johannesburg",
    "ANC Joburg regional chair",
    "Government of Local Unity", "GLU Joburg",
  ],

  "Herman Mashaba": [
    "Herman Mashaba", "Mashaba",
    "ActionSA leader", "ActionSA Joburg candidate",
    "Black Like Me", "Mashaba mayor",
    "Mashaba coalition", "Mashaba privatisation",
  ],

  "Helen Zille": [
    "Helen Zille", "Zille",
    "DA Joburg mayoral candidate",
    "Zille Joburg", "Zille water",
    "Zille privatisation", "Pothole Alliance",
    "Iron Lady DA",
  ],

  "Kenny Kunene": [
    "Kenny Kunene", "Kunene",
    "PA Joburg mayoral candidate",
    "Kunene Joburg", "Patriotic Alliance Joburg",
  ],

  "Nasiphi Moya": [
    "Nasiphi Moya", "Moya Tshwane",
    "Tshwane mayor", "ActionSA Tshwane mayor",
    "Moya HIV council", "Moya crime raids",
    "Moya Tshwane anti-crime",
  ],

  "Jongizizwe Dlabathi": [
    "Jongizizwe Dlabathi", "Dlabathi",
    "ANC Ekurhuleni regional chair", "Dlabathi stepped aside",
  ],

  "Xolani Khumalo": [
    "Xolani Khumalo", "Khumalo ActionSA",
    "Sizok'thola", "Sizokthola",
    "Moja Love drug bust", "ActionSA Ekurhuleni candidate",
    "Windsor East shooting", "Khumalo court case",
    "Duma Radebe Khumalo",
  ],

  "Nhlanhla Lux Dlamini": [
    "Nhlanhla Lux Dlamini", "Nhlanhla Lux", "Lux Dlamini",
    "Operation Dudula founder", "Dudula founder",
    "put south africans first",
  ],

  "Zandile Dabula": [
    "Zandile Dabula", "Dabula",
    "Operation Dudula leader", "Dudula leader",
    "Abahambe", "Dudula movement",
  ],

  "Jacob Khawe": [
    "Jacob Khawe", "Khawe",
    "Emfuleni mayor", "mayor Emfuleni",
  ],

  "Lesetja Senona": [
    "Lesetja Senona", "Senona",
    "KZN Hawks head", "KwaZulu-Natal Hawks",
    "Senona Matlala", "Senona Mkhwanazi",
  ],

  "Richard Shibiri": [
    "Richard Shibiri", "Shibiri",
    "suspended organised crime head", "SAPS organised crime",
    "Shibiri Medicare24", "Shibiri Matlala",
  ],

  "Julius Mkhwanazi EMPD": [
    "Julius Mkhwanazi", "EMPD deputy chief",
    "Ekurhuleni metro police chief",
    "Julius Mkhwanazi commission",
  ],

  "Dumisani Khumalo": [
    "Dumisani Khumalo", "Khumalo Crime Intelligence",
    "Crime Intelligence head arrested",
    "Philani Lushaba", "Josias Lekalakala",
    "Dineo Mokwele", "Crime Intelligence arrests",
  ],

  "Mpho Mafole": [
    "Mpho Mafole", "Mafole",
    "municipal auditor murdered", "Ekurhuleni auditor murder",
    "News24 Hunted series", "Hunted Ekurhuleni",
  ],

  "Bheki Cele": [
    "Bheki Cele", "Cele",
    "former police minister Cele",
  ],

  "Nathi Mthethwa": [
    "Nathi Mthethwa", "Mthethwa",
    "former police minister Mthethwa",
  ],

  "Retief Odendaal": [
    "Retief Odendaal", "Odendaal",
    "DA NMB", "Nelson Mandela Bay DA candidate",
    "NMB mayor candidate",
  ],

  "Fadiel Adams": [
    "Fadiel Adams", "Adams NCC",
    "National Coloured Congress", "NCC MP",
    "Adams intel documents",
  ],

  "Mary de Haas": [
    "Mary de Haas", "De Haas",
    "Professor de Haas", "PKTT letter",
    "political killings researcher",
  ],

  "Marius van der Merwe": [
    "Marius van der Merwe", "Witness D",
    "Madlanga Witness D", "witness killed commission",
  ],

  "Wiandre Pretorius": [
    "Wiandre Pretorius", "Pretorius commission",
    "commission witness death",
  ],

  "Pieter du Toit": [
    "Pieter du Toit", "du Toit News24",
    "News24 investigations", "press freedom Ekurhuleni",
  ],

  // ============================================================
  // BATCH 2 — ADDITIONAL PERSONS AND INSTITUTIONS
  // ============================================================

  "Mbuyiseni Ndlozi": [
    "Mbuyiseni Ndlozi", "Ndlozi", "Dr Ndlozi",
    "EFF spokesperson", "EFF parliament Ndlozi",
  ],

  "Mmusi Maimane": [
    "Mmusi Maimane", "Maimane",
    "BOSA", "Build One South Africa",
    "Unite for Change Maimane",
  ],

  "Vuyiswa Ramokgopa": [
    "Vuyiswa Ramokgopa", "Ramokgopa ANC",
    "health portfolio committee",
  ],

  "Angie Motshekga": [
    "Angie Motshekga", "Motshekga",
    "Defence Minister", "minister of defence",
    "SANDF", "South African National Defence Force",
  ],

  "Blade Nzimande": [
    "Blade Nzimande", "Nzimande",
    "Higher Education Minister", "SACP secretary general",
    "SACP", "South African Communist Party",
  ],

  "Nkosazana Dlamini-Zuma": [
    "Nkosazana Dlamini-Zuma", "Dlamini-Zuma", "NDZ",
    "ANC NEC Dlamini-Zuma",
  ],

  "Lindiwe Sisulu": [
    "Lindiwe Sisulu", "Sisulu",
    "ANC dissenter Sisulu", "Sisulu ANC faction",
  ],

  "Thulas Nxesi": [
    "Thulas Nxesi", "Nxesi",
    "Employment Labour Minister", "minister of labour",
  ],

  "Zizi Kodwa": [
    "Zizi Kodwa", "Kodwa",
    "former State Security Minister",
    "Kodwa corruption", "Kodwa resignation",
  ],

  "Pravin Gordhan": [
    "Pravin Gordhan", "Gordhan",
    "former Public Enterprises Minister",
    "Gordhan Zondo", "Gordhan SOE",
  ],

  "Thami Ntuli": [
    "Thami Ntuli", "Ntuli KZN",
    "KZN premier", "Premier KwaZulu-Natal",
    "KZN ANC premier",
  ],

  "Zandile Gumede": [
    "Zandile Gumede", "Gumede",
    "Durban mayor corruption",
    "eThekwini mayor", "Gumede trial",
  ],

  "Velenkosini Hlabisa": [
    "Velenkosini Hlabisa", "Hlabisa",
    "IFP leader", "IFP president",
  ],

  "Kenneth Meshoe": [
    "Kenneth Meshoe", "Meshoe",
    "ACDP leader", "ACDP president",
  ],

  "Bantu Holomisa": [
    "Bantu Holomisa", "Holomisa",
    "UDM leader", "United Democratic Movement leader",
  ],

  "John Steenhuisen": [
    "John Steenhuisen", "Steenhuisen",
    "DA leader", "DA federal leader",
    "Leader of the Opposition",
    "Steenhuisen GNU", "Steenhuisen Zille",
    "Steenhuisen credit card", "DA capture",
  ],

  "Kholeka Gcaleka": [
    "Kholeka Gcaleka", "Gcaleka",
    "Public Protector", "Office of the Public Protector",
  ],

  "Tsakani Maluleke": [
    "Tsakani Maluleke", "Maluleke",
    "Auditor-General", "AGSA",
    "audit outcomes", "clean audit",
    "qualified audit", "irregular expenditure report",
  ],

  "Sibonelo Cele": [
    "Sibonelo Cele", "Cele KZN",
    "KZN ANC", "ANC KZN chair",
  ],

  "Veronica Mente": [
    "Veronica Mente", "Mente EFF",
    "EFF Public Works", "portfolio committee public works",
  ],

  "Naledi Pandor": [
    "Naledi Pandor", "Pandor",
    "former International Relations Minister",
    "Pandor ANC", "Pandor foreign policy",
  ],

  "Solly Msimanga": [
    "Solly Msimanga", "Msimanga",
    "DA Gauteng leader", "Gauteng DA",
    "Msimanga 2026", "DA Gauteng premier candidate",
  ],

  "Geordin Hill-Lewis": [
    "Geordin Hill-Lewis", "Hill-Lewis",
    "Cape Town mayor", "mayor Cape Town",
    "City of Cape Town",
  ],

  "Alan Winde": [
    "Alan Winde", "Winde",
    "Western Cape premier", "Premier Western Cape",
    "Western Cape DA",
  ],

  "Gavin Watson": [
    "Gavin Watson", "Bosasa", "African Global Operations",
  ],

  "Mondli Gungubele": [
    "Mondli Gungubele", "Gungubele",
    "ANC spokesperson", "ANC parliamentary spokesperson",
  ],

  "Cilliers Brink": [
    "Cilliers Brink", "Brink Tshwane",
    "DA Tshwane", "Tshwane DA caucus",
    "former Tshwane mayor",
  ],

  "Loyiso Masuku": [
    "Loyiso Masuku", "Masuku",
    "ANC Joburg mayoral candidate",
    "Masuku Joburg",
  ],

  "Kabelo Gwamanda": [
    "Kabelo Gwamanda", "Gwamanda",
    "former Joburg mayor", "Al Jama-ah Joburg",
  ],

  "Mpho Phalatse": [
    "Mpho Phalatse", "Phalatse",
    "former DA Joburg mayor",
    "Phalatse Joburg 2026",
  ],

  "Gary van Niekerk": [
    "Gary van Niekerk", "Van Niekerk NMB",
    "Northern Alliance NMB",
    "Nelson Mandela Bay interim mayor",
  ],

  "Eugene Johnson": [
    "Eugene Johnson", "Johnson NMB",
    "ANC Nelson Mandela Bay",
    "NMB ANC mayor",
  ],

  "Jacob Mamabolo": [
    "Jacob Mamabolo", "Mamabolo",
    "Gauteng COGTA MEC",
    "MEC cooperative governance Gauteng",
    "Emfuleni intervention",
  ],

  "Maubane Mahlare": [
    "Maubane Mahlare", "Mahlare",
    "Rand Water MD", "Rand Water managing director",
    "Emfuleni SPV", "Emfuleni takeover",
  ],

  // ============================================================
  // BATCH 3 — INSTITUTIONS, CONTEXT ENTITIES, ADDITIONAL PERSONS
  // ============================================================

  "IEC": [
    "IEC", "Electoral Commission",
    "Electoral Commission of South Africa",
    "elections.org.za", "IEC press release",
    "voter registration drive", "voters roll",
    "ward boundary demarcation", "party liaison committee",
    "results operations centre", "IEC announcement",
  ],

  "Mosotho Moepya": [
    "Mosotho Moepya", "Moepya",
    "IEC chairperson", "IEC chair",
    "Electoral Commission chairperson",
  ],

  "LGE 2026": [
    "LGE 2026", "LGE2026",
    "local government elections 2026",
    "municipal elections 2026", "ward elections",
    "voter registration", "voters roll",
    "ward councillor", "proportional representation",
    "ward boundary", "demarcation", "MDB",
    "by-election", "election date 2026",
    "election campaign 2026", "CoGTA election",
  ],

  "Malebo Kobe": [
    "Malebo Kobe", "Kobe journalist",
  ],

  "General Shibiri": [
    "General Shibiri", "Shibiri SANDF",
    "Lt Gen Shibiri", "Lieutenant General Shibiri",
    "SANDF Shibiri", "Shibiri army",
  ],

  "Allan Beesley": [
    "Allan Beesley", "Alan Beesley", "Beesley",
  ],

  "Molapi Soviet Lekganyane": [
    "Molapi Soviet Lekganyane", "Lekganyane",
    "ad hoc committee chair",
    "ANC ad hoc committee chairperson",
  ],

  "Norman Arendse": [
    "Norman Arendse", "Arendse SC",
    "Norman Arendse SC", "ad hoc evidence leader Arendse",
  ],

  "Enoch Godongwana": [
    "Enoch Godongwana", "Godongwana",
    "Finance Minister", "minister of finance",
    "Budget 2025", "Budget 2026", "Budget speech",
    "medium term budget", "MTBPS", "National Treasury",
    "fiscal framework", "revenue shortfall",
  ],

  "Paul Mashatile": [
    "Paul Mashatile", "Mashatile",
    "Deputy President", "deputy president Mashatile",
  ],

  "Khumbudzo Ntshavheni": [
    "Khumbudzo Ntshavheni", "Ntshavheni",
    "Minister in the Presidency", "2026 election date",
  ],

  "Shamila Batohi": [
    "Shamila Batohi", "Batohi",
    "NPA head", "National Director of Public Prosecutions",
    "NDPP",
  ],

  "Gwede Mantashe": [
    "Gwede Mantashe", "Mantashe",
    "Minerals and Energy", "minister of minerals",
  ],

  "Teboho Loate": [
    "Teboho Loate", "Loate",
    "COPE leader", "COPE acting leader",
  ],

  "Mosiuoa Lekota": [
    "Mosiuoa Lekota", "Terror Lekota", "Lekota",
    "COPE founder", "COPE co-founder",
    "COPE president", "Lekota death",
  ],

  "Pieter Groenewald": [
    "Pieter Groenewald", "Groenewald",
    "FF+ leader", "Freedom Front Plus leader",
  ],

  "Ronald Lamola": [
    "Ronald Lamola", "Lamola",
    "International Relations Lamola",
  ],

  "Tembisa Hospital": [
    "Tembisa Hospital", "Tembisa looting",
    "R2.3 billion Tembisa", "SIU Tembisa",
    "Tembisa procurement fraud",
  ],

  "Border Management Authority": [
    "Border Management Authority", "BMA",
    "Michael Masiapato", "ports of entry corruption",
    "BMA dismissals", "Beit Bridge border",
  ],

  // ============================================================
  // BATCH 4 — CIVIL SOCIETY, UNIONS, WATCHDOGS
  // ============================================================

  "AfriForum": [
    "AfriForum", "Afriforum",
    "Ernst Roets", "Kallie Kriel",
    "AfriForum court", "AfriForum case",
    "civil rights AfriForum", "Solidarity movement AfriForum",
  ],

  "Solidarity Union": [
    "Solidarity union", "Solidariteit",
    "trade union Solidarity",
    "Solidarity Research Institute",
  ],

  "COSATU": [
    "COSATU", "Congress of South African Trade Unions",
    "Zingiswa Losi", "COSATU strike",
    "COSATU federation", "tripartite alliance labour",
  ],

  "SAFTU": [
    "SAFTU", "South African Federation of Trade Unions",
    "Zwelinzima Vavi", "SAFTU strike",
  ],

  "OUTA": [
    "OUTA", "Organisation Undoing Tax Abuse",
    "Wayne Duvenage", "OUTA court",
    "OUTA toll", "OUTA e-tolls",
  ],

  "IRR": [
    "IRR", "Institute of Race Relations",
    "South Africa Institute of Race Relations",
    "IRR report", "IRR research",
  ],

  "Right2Know": [
    "Right2Know", "R2K",
    "Right to Know Campaign",
    "media freedom R2K",
  ],

  // ============================================================
  // BATCH 4 — ADDITIONAL PERSON ENTITIES
  // ============================================================

  "Mcebisi Jonas": [
    "Mcebisi Jonas", "Jonas",
    "former deputy minister Jonas",
    "Gupta offer Jonas",
  ],

  "Sipho Pityana": [
    "Sipho Pityana", "Pityana",
    "ANC reform", "Save South Africa Pityana",
  ],

  "Gayton McKenzie": [
    "Gayton McKenzie", "McKenzie PA",
    "Patriotic Alliance leader",
  ],
};

// ============================================================
// CONTEXT_KEYWORDS — high-signal political terms that flag an
// article as politically relevant regardless of entity match.
// Articles matching context keywords get passed to the LLM
// for full entity attribution even if no entity keyword fires.
// ============================================================

export const CONTEXT_KEYWORDS: string[] = [

  // === COMMISSIONS AND INQUIRIES ===
  "Madlanga Commission", "Madlanga inquiry",
  "Madlanga Commission of Inquiry",
  "ad hoc committee", "ad hoc committee Mkhwanazi",
  "parliamentary ad hoc committee",
  "Zondo Commission", "state capture commission",
  "Khampepe Commission", "Seriti Commission",
  "commission of inquiry", "judicial commission",
  "Brigitte Mabandla Justice College",
  "commission extension", "commission deadline",
  "commission Phase 3", "commission interim report",

  // === POLICE AND CRIME INTELLIGENCE ===
  "SAPS", "South African Police Service",
  "Crime Intelligence", "crime intelligence unit",
  "Hawks", "Directorate for Priority Crime Investigation",
  "IPID", "Independent Police Investigative Directorate",
  "NPA", "National Prosecuting Authority",
  "IDAC", "Investigating Directorate Against Corruption",
  "NATJOINTS", "SSA", "State Security Agency",
  "political killings", "Political Killings Task Team", "PKTT",
  "KZN political murders", "KZN political killings",
  "Big Five cartel", "Medicare24",
  "R360 million tender", "R360m SAPS",
  "Witness D", "Witness F", "Witness X",
  "police minister", "deputy national commissioner",
  "national police commissioner",
  "crime intelligence arrests",
  "SIU", "Special Investigating Unit",
  "Special Tribunal",
  "NPA dossier", "Hawks probe",

  // === GOVERNMENT OF NATIONAL UNITY ===
  "GNU", "Government of National Unity",
  "GNU stability", "GNU fracture",
  "GNU partner", "GNU coalition",
  "coalition government", "coalition negotiations",
  "coalition instability", "coalition collapse",
  "multiparty coalition", "minority government",
  "government of provincial unity", "GPU",
  "motion of no confidence", "no confidence vote",

  // === 2026 LOCAL ELECTIONS ===
  "2026 elections", "2026 local elections",
  "2026 municipal elections", "local government elections",
  "IEC", "Electoral Commission",
  "voter registration", "ward councillor",
  "ward candidate", "ward election",
  "by-election", "byelection",
  "Electoral Court",

  // === METROS ===
  "City of Johannesburg", "Joburg mayor", "mayoral chain",
  "mayoral committee", "Mayco",
  "City Power", "Johannesburg Water",
  "Johannesburg Roads Agency", "Pikitup",
  "Government of Local Unity", "GLU",
  "City of Tshwane", "Tshwane House",
  "Pretoria mayor", "Tshwane coalition",
  "Rooiwal Wastewater", "Tshwane debt Eskom",
  "City of Ekurhuleni", "Ekurhuleni mayor",
  "Tembisa", "EMPD", "Ekurhuleni coalition",
  "Ekurhuleni mayco", "Ekurhuleni water",
  "Tembisa Hospital", "Tembisa looting",
  "Nelson Mandela Bay", "NMB metro",
  "Gqeberha mayor", "Port Elizabeth mayor",
  "NMB coalition", "Eastern Cape metro",

  // === PARLIAMENT ===
  "National Assembly", "NCOP",
  "parliamentary committee", "portfolio committee",
  "SCOPA", "Standing Committee on Public Accounts",
  "parliament debate", "budget vote",
  "SONA", "state of the nation address",
  "parliamentary question", "oral question",
  "National Council of Provinces",

  // === POLICY FLASHPOINTS ===
  "load shedding", "loadshedding",
  "NHI", "National Health Insurance",
  "Expropriation Act", "expropriation without compensation",
  "BELA Act", "Basic Education Laws Amendment",
  "Eskom", "Eskom debt", "energy crisis",
  "energy availability factor",
  "IRP 2025", "Integrated Resource Plan",
  "NTCOSA", "wholesale electricity market",
  "Rand Water", "water crisis",
  "Hammanskraal cholera", "Hammanskraal water",
  "Emfuleni water", "Vaal River sewage",
  "service delivery", "service delivery failure",
  "irregular expenditure", "fruitless expenditure",
  "clean audit", "Section 139",
  "municipal debt Eskom", "Eskom debt municipalities",

  // === IMMIGRATION AND BORDER ===
  "March in March", "Operation Dudula",
  "Dudula movement", "Abahambe",
  "Put South Africans First", "PSAF",
  "illegal immigrants", "undocumented foreigners",
  "undocumented migrants", "illegal immigration",
  "Border Management Authority", "BMA",
  "Beit Bridge", "border control",
  "deportation", "xenophobia",
  "Home Affairs", "Home Affairs corruption",
  "ETA Home Affairs", "electronic travel authorisation",
  "Njabulo Nzuza", "Operation HI-TIVISE",

  // === PROVINCIAL ===
  "Gauteng premier", "KZN premier",
  "Western Cape premier", "Eastern Cape premier",
  "Limpopo premier", "Mpumalanga premier",
  "North West premier", "Free State premier",
  "Northern Cape premier",
  "Gauteng provincial", "KZN provincial",
  "provincial legislature", "MEC",
  "COGTA", "cooperative governance",

  // === TEMBISA / SIU / MAUMELA ===
  "R2.3 billion Tembisa", "Tembisa Hospital looting",
  "SIU Tembisa", "SIU Black Pepper",
  "Maumela syndicate", "Bantry Bay mansion",
  "Pagani Huayra", "SIU preservation order",
  "Special Tribunal order",

  // === MADLANGA-SPECIFIC TERMS ===
  "Suliman Carrim", "Suleiman Carrim",
  "Hangwani Maumela", "Morgan Maumela",
  "Brown Mogotsi", "Cat Matlala", "Vusimuzi Matlala",
  "Medicare24", "R360m tender",
  "Witness F", "Witness D", "Witness X",
  "PKTT", "political killings task team",
  "Big Five cartel", "KZN cartel",
  "Feroz Khan", "crime intelligence counter-security",
  "Ziggy Carrim", "Tamiez",
  "Kameel Premhid", "Matthew Chaskalson",
  "Adila Hassim", "Sesi Baloyi",
  "Jeremy Michaels commission",
  "commission contempt", "subpoena commission",
  "in-camera testimony", "commission death threat",

  // === ANC INTERNAL ===
  "ANC NEC", "ANC step aside",
  "ANC lekgotla", "ANC NGC",
  "ANC conference", "ANC regional",
  "cadre deployment", "ANC deployment committee",
  "ANC factionalism",

  // === ANTI-CORRUPTION / STATE CAPTURE ===
  "state capture", "Zondo",
  "corruption charges", "tender fraud",
  "procurement irregularity", "irregular tender",
  "looting", "graft",
  "whistleblower", "witness protection",
  "Hawks arrest", "NPA prosecution",
  "asset forfeiture", "preservation order",

  // === GNU FOREIGN POLICY ===
  "ANC foreign policy", "Mbalula Iran",
  "Mbalula Khamenei", "SA Iran relations",
  "GNU foreign policy", "ANC Israel",
  "ANC Hamas", "ANC Russia",
  "BRICS South Africa",

  // === LGE 2026 / ELECTIONS ===
  "LGE 2026", "LGE2026",
  "municipal elections 2026", "ward elections",
  "voters roll", "proportional representation",
  "ward boundary", "demarcation", "MDB",
  "Mosotho Moepya", "election date", "election campaign",

  // === KEY PERSONS ===
  "Malebo Kobe", "General Shibiri", "Allan Beesley",
  "Godongwana", "Finance Minister", "National Treasury",
  "Budget speech", "MTBPS", "fiscal framework",
  "Paul Mashatile", "Deputy President",
  "NDPP", "National Director of Public Prosecutions",
  "Auditor-General", "AGSA", "audit outcomes",
  "Public Protector",
  "BOSA", "Build One South Africa",
  "SACP", "South African Communist Party",
  "SANDF", "South African National Defence Force",
  "Terror Lekota", "COPE founder", "Teboho Loate",

  // === POLICY / INSTITUTIONS ===
  "SIU Special Tribunal",
  "coalition fracture",
  "Section 139 intervention",
  "Emfuleni SPV",
  "NHI implementation", "NHI court challenge",
  "Prasa", "passenger rail", "Transnet",

  // === CIVIL SOCIETY / WATCHDOGS ===
  "AfriForum", "Afriforum", "Ernst Roets", "Kallie Kriel",
  "COSATU", "SAFTU", "Zwelinzima Vavi", "Zingiswa Losi",
  "OUTA", "Wayne Duvenage", "toll road", "e-tolls",
  "IRR", "Institute of Race Relations",
  "Right2Know", "R2K", "media freedom",

  // === KEY POLITICAL FIGURES ===
  "Helen Zille", "Fikile Mbalula", "Panyaza Lesufi",
  "Gayton McKenzie", "Patriotic Alliance",
  "Rise Mzansi", "Songezo Zibi",
  "ActionSA", "Herman Mashaba",

  // === BROADER POLITICAL / LEGAL ===
  "civil society", "trade union", "labour federation",
  "tripartite alliance", "SACP alliance",
  "constitutional court", "court interdict",
  "land expropriation court",
  "Section 25", "land reform court",
  "hate speech", "free speech",
];

// Pre-compiled context keyword patterns for fast matching
const contextPatterns: RegExp[] = CONTEXT_KEYWORDS.map((kw) =>
  new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i')
);

/**
 * Check if text matches any context keyword.
 * Articles matching context keywords should be passed to the LLM
 * for full entity attribution even without entity keyword matches.
 */
export function matchesContextKeywords(text: string): boolean {
  return contextPatterns.some((pattern) => pattern.test(text));
}

// ============================================================
// Core classifier logic — unchanged
// ============================================================

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildKeywordPattern(keyword: string): RegExp {
  const escaped = escapeRegex(keyword);
  return new RegExp(`\\b${escaped}\\b`, 'i');
}

export async function loadEntities(supabase: SupabaseClient): Promise<Entity[]> {
  const { data, error } = await supabase
    .from('entities')
    .select('*')
    .eq('active', true);

  if (error) throw error;
  return data as Entity[];
}

export function classifyArticle(
  title: string | null,
  summary: string | null,
  content: string | null,
  entities: Entity[]
): EntityMention[] {
  const searchText = [title, summary, content].filter(Boolean).join(' ');
  const mentions: EntityMention[] = [];

  for (const entity of entities) {
    const matched = entity.keywords.some((keyword) =>
      buildKeywordPattern(keyword).test(searchText)
    );

    if (matched) {
      mentions.push({
        entity_id: entity.id,
        sentiment_score: 0,
        confidence: KEYWORD_CONFIDENCE,
      });
    }
  }

  return mentions;
}

export const KEYWORD_MODEL = 'keyword-v1';

/** The classification fields a keyword pass produces. */
export interface KeywordClassification {
  entity_mentions: EntityMention[];
  classifier_stage: 'keyword' | 'no_match';
  classifier_confidence: number | null;
  model_used: string | null;
  province_tags: string[];
}

/**
 * Classifies from text already in memory and returns the fields to persist.
 *
 * updateArticleClassification below needs a round trip because it is handed
 * only an article id. An ingestion run already holds the title and body, so it
 * can classify BEFORE the insert and store the result in the same write —
 * no second query, no queue, and no window in which a stored article is
 * invisible to the dashboard because its entity_mentions are still empty.
 *
 * Pure and total: tagProvinces never throws, and an entity with no keywords
 * simply does not match.
 */
export function classifyArticleFields(
  title: string | null,
  summary: string | null,
  content: string | null,
  entities: Entity[]
): KeywordClassification {
  const mentions = classifyArticle(title, summary, content, entities);
  const searchText = [title, summary, content].filter(Boolean).join(' ');
  const contextMatch = mentions.length === 0 && matchesContextKeywords(searchText);
  const isRelevant = mentions.length > 0 || contextMatch;
  return {
    entity_mentions: mentions,
    classifier_stage: isRelevant ? 'keyword' : 'no_match',
    classifier_confidence: isRelevant ? KEYWORD_CONFIDENCE : null,
    model_used: isRelevant ? KEYWORD_MODEL : null,
    province_tags: tagProvinces(`${title ?? ''} ${content ?? ''}`),
  };
}

export async function getUnprocessedArticles(
  supabase: SupabaseClient
): Promise<Article[]> {
  const { data, error } = await supabase
    .from('articles')
    .select('*')
    .eq('classifier_stage', 'unprocessed')
    .limit(BATCH_SIZE);

  if (error) throw error;
  return data as Article[];
}

export async function updateArticleClassification(
  articleId: string,
  entityMentions: EntityMention[],
  supabase: SupabaseClient,
  contextMatch: boolean = false,
): Promise<void> {
  const hasMatches = entityMentions.length > 0;
  const isRelevant = hasMatches || contextMatch;

  // Phase A geographic tagging. This function only receives the article id, so
  // fetch title + content to run the province gazetteer. tagProvinces() is pure
  // and never throws (returns [] on any issue), and the write below is additive
  // — it only adds province_tags alongside the existing classification fields.
  let provinceTags: string[] = [];
  const { data: articleRow } = await supabase
    .from('articles')
    .select('title, content')
    .eq('id', articleId)
    .single();
  const row = articleRow as { title: string | null; content: string | null } | null;
  if (row) {
    provinceTags = tagProvinces(`${row.title ?? ''} ${row.content ?? ''}`);
  }

  const { error } = await supabase
    .from('articles')
    .update({
      entity_mentions: entityMentions,
      classifier_stage: isRelevant ? 'keyword' : 'no_match',
      classifier_confidence: isRelevant ? KEYWORD_CONFIDENCE : null,
      model_used: isRelevant ? KEYWORD_MODEL : null,
      province_tags: provinceTags,
    })
    .eq('id', articleId);

  if (error) throw error;
}
