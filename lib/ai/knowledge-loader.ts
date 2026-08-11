import type { SupabaseClient } from '@supabase/supabase-js';
import { load as loadHtml } from 'cheerio';
import { createServiceClient } from '@/lib/supabase/server';
import { safeRemoteFetch } from '@/lib/http/safe-remote-fetch';
import {
  MAX_DOCUMENT_CHARACTERS,
  MAX_DOCUMENT_CHUNKS,
  MAX_DOCUMENT_PAGES,
  MAX_REMOTE_DOCUMENT_BYTES,
} from '@/lib/knowledge/limits';

export {
  MAX_DOCUMENT_CHARACTERS,
  MAX_DOCUMENT_CHUNKS,
  MAX_DOCUMENT_PAGES,
  MAX_REMOTE_DOCUMENT_BYTES,
} from '@/lib/knowledge/limits';

const extractPDFText = async (buffer: Buffer): Promise<string> => {
  const pdfjsLib = await import('pdfjs-dist/legacy/build/pdf.mjs');
  pdfjsLib.GlobalWorkerOptions.workerSrc = '';

  const uint8Array = new Uint8Array(buffer);
  const pdf = await pdfjsLib.getDocument({
    data: uint8Array,
    useWorkerFetch: false,
    isEvalSupported: false,
    useSystemFonts: true,
  }).promise;

  if (pdf.numPages > MAX_DOCUMENT_PAGES) {
    await pdf.destroy();
    throw new Error('DOCUMENT_PAGE_LIMIT_EXCEEDED');
  }

  const pages: string[] = [];
  let characters = 0;
  try {
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      const content = await page.getTextContent();
      const text = content.items
        .map((item) => {
          const value = item as { str?: unknown };
          return typeof value.str === 'string' ? value.str : '';
        })
        .join(' ');
      characters += text.length + 1;
      if (characters > MAX_DOCUMENT_CHARACTERS) {
        throw new Error('DOCUMENT_TEXT_LIMIT_EXCEEDED');
      }
      pages.push(text);
    }
    return pages.join('\n');
  } finally {
    await pdf.destroy();
  }
};

const TRIGGER_KEYWORDS = [
  'popia', 'electoral', 'manifesto', 'press code', 'constitution',
  'act', 'section', 'regulation', 'legal', 'law', 'compliance',
  'rights', 'obligation', 'history', 'past', 'previous', 'before',
  'historical', '2021', '2024', '2019', 'zuma', 'zondo', 'gnu',
  'election result',
];

export function chunkText(text: string, chunkSize: number = 500): string[] {
  if (!Number.isInteger(chunkSize) || chunkSize < 1) return [];
  const words = text.trim().split(/\s+/u).filter(Boolean);
  const chunks: string[] = [];
  for (let index = 0; index < words.length; index += chunkSize) {
    chunks.push(words.slice(index, index + chunkSize).join(' '));
  }
  return chunks;
}

function documentFailureCode(error: unknown): string {
  const code = error instanceof Error ? error.message : '';
  const allowed = new Set([
    'DOCUMENT_PAGE_LIMIT_EXCEEDED',
    'DOCUMENT_TEXT_LIMIT_EXCEEDED',
    'REMOTE_ADDRESS_BLOCKED',
    'REMOTE_DNS_FAILED',
    'REMOTE_ENCODING_BLOCKED',
    'REMOTE_HOST_BLOCKED',
    'REMOTE_REDIRECT_INVALID',
    'REMOTE_REDIRECT_LIMIT',
    'REMOTE_RESPONSE_TOO_LARGE',
    'REMOTE_TIMEOUT',
    'REMOTE_URL_CREDENTIALS_BLOCKED',
    'REMOTE_URL_INVALID',
    'REMOTE_URL_PORT_BLOCKED',
    'REMOTE_URL_SCHEME_BLOCKED',
  ]);
  return allowed.has(code) ? code : 'REMOTE_DOCUMENT_FAILED';
}

export async function loadDocumentFromUrl(
  url: string,
  documentName: string,
  documentType: string,
  supabase?: SupabaseClient
): Promise<{ chunks_loaded: number; error?: string }> {
  const db = supabase ?? createServiceClient();

  let text: string;

  try {
    const response = await safeRemoteFetch(url, { maxBytes: MAX_REMOTE_DOCUMENT_BYTES });
    if (response.status < 200 || response.status >= 300) {
      return { chunks_loaded: 0, error: 'REMOTE_HTTP_FAILED' };
    }

    const isPdf = response.body.subarray(0, 5).toString('ascii') === '%PDF-';
    if (isPdf) {
      text = await extractPDFText(response.body);
    } else {
      if (response.contentType.includes('application/pdf')) {
        return { chunks_loaded: 0, error: 'PDF_SIGNATURE_INVALID' };
      }
      const html = loadHtml(response.body.toString('utf8'));
      html('script, style, noscript, template, svg').remove();
      text = html('body').text().replace(/\s+/gu, ' ').trim();
    }
  } catch (err) {
    return { chunks_loaded: 0, error: documentFailureCode(err) };
  }

  if (text.length > MAX_DOCUMENT_CHARACTERS) {
    return { chunks_loaded: 0, error: 'DOCUMENT_TEXT_LIMIT_EXCEEDED' };
  }
  if (!text || text.length < 50) {
    return { chunks_loaded: 0, error: 'DOCUMENT_TEXT_EMPTY' };
  }

  const chunks = chunkText(text);
  if (chunks.length > MAX_DOCUMENT_CHUNKS) {
    return { chunks_loaded: 0, error: 'DOCUMENT_CHUNK_LIMIT_EXCEEDED' };
  }

  // Delete existing chunks for this document
  const { error: deleteError } = await db
    .from('knowledge_base')
    .delete()
    .eq('document_name', documentName);
  if (deleteError) {
    return { chunks_loaded: 0, error: 'KNOWLEDGE_DELETE_FAILED' };
  }

  // Insert all chunks
  const rows = chunks.map((chunk, index) => ({
    document_name: documentName,
    document_type: documentType,
    chunk_index: index,
    chunk_text: chunk,
    source_url: url,
    auto_fetched: true,
  }));

  const { error } = await db.from('knowledge_base').insert(rows);
  if (error) {
    return { chunks_loaded: 0, error: 'KNOWLEDGE_INSERT_FAILED' };
  }

  return { chunks_loaded: chunks.length };
}

const STARTER_CHUNKS: Array<{ document_name: string; document_type: string; chunk_index: number; chunk_text: string }> = [
  // ── Legislation and Regulatory Framework ──
  {
    document_name: 'POPIA Summary',
    document_type: 'legislation',
    chunk_index: 0,
    chunk_text: `POPIA (Protection of Personal Information Act 4 of 2013) applies to any person or organisation processing personal information in South Africa. Eight conditions for lawful processing: accountability, processing limitation, purpose specification, further processing limitation, information quality, openness, security safeguards, data subject participation. Key obligations: appoint an Information Officer; register with Information Regulator at inforeg.org.za; notify data subjects and Regulator within 72 hours of a security compromise; implement reasonable technical and organisational security safeguards. Data subjects have rights: access their information, correct it, delete it, object to processing, and complain to the Regulator. Special personal information (race, health, religion, political views, trade union membership) requires explicit consent. Penalties: up to R10 million fine or 10 years imprisonment or both. Direct marketing requires prior consent. Trans-border data flows require adequate protection. Responsible party bears full accountability for all operators processing on its behalf.`,
  },
  {
    document_name: 'SA Press Code 2022',
    document_type: 'press_code',
    chunk_index: 0,
    chunk_text: `South African Press Code (2022) applies to PCSA member publications. Core principles: truth and accuracy — news must be accurate, contextualised, not misleading; distinguish clearly between news, comment, and advertising; provide right of reply before publication of serious allegations; respect privacy except where overridden by genuine public interest; do not harass or intimidate sources or subjects; headlines must reflect article content accurately; corrections must be published promptly and with equivalent prominence to original error. Conflicts of interest must be disclosed. Journalists cannot accept gifts or inducements that may compromise independence. Photographs and headlines must not mislead. Suicide reporting guidelines apply. Children: do not publish names or images of minor victims of crime or abuse without consent. Complaints: to Press Ombudsman within 20 working days; free process; remedies include corrections, apologies, right of reply, public reprimand. Does not apply to social media users, bloggers, or non-PCSA publications.`,
  },
  {
    document_name: 'Electoral Act Overview',
    document_type: 'legislation',
    chunk_index: 0,
    chunk_text: `Electoral Act 73 of 1998 governs national and provincial elections. IEC (Independent Electoral Commission) is the constitutional body that manages all elections — independent and impartial. IEC powers: establish and maintain voters roll; delimit voting districts; accredit observers; declare results; adjudicate electoral disputes at first instance. Party liaison committees operate at national, provincial, and local level. Candidates must be SA citizens, not disqualified by criminal record, not mentally ill. Political Party Funding Act 6 of 2018 requires disclosure of donations above R100,000; prohibits foreign donations; allocates Represented Parties Fund and Multi-Party Democracy Fund. Electoral Code of Conduct: parties must not intimidate voters; no campaigning within 100m of polling station; must remove campaign material before election day. Results disputes: lodge within 48 hours with IEC; appeal to Electoral Court; final appeal to Supreme Court of Appeal.`,
  },
  {
    document_name: 'LGE 2026 Context',
    document_type: 'history',
    chunk_index: 0,
    chunk_text: `Local Government Elections 2026 election window: 2 November 2026 to 30 January 2027. President proclaims date on recommendation of IEC. CoGTA minister Velenkosini Hlabisa responsible for proclamation. IEC chairperson Mosotho Moepya leads preparations. 2021 LGE results: ANC 46% nationally, DA 22%, EFF 10%, ActionSA 2%, IFP 3%, ATM 1%. ANC lost outright majority in Johannesburg (33%), Tshwane (33%), Ekurhuleni (37%), Nelson Mandela Bay (23%). Key metros became coalition battlegrounds 2021-2026. Coalition instability: Johannesburg had 7 mayors in 5 years. MDB ward boundary changes affect seat counts. 508 registered political parties as of March 2026. Key issues for 2026: GNU stability impact on ANC vote, MK Party threat to ANC in KZN, DA consolidation in Western Cape, EFF recovery after 2024 decline. LGE uses mixed proportional system: ward seats (first past the post) plus PR seats. Service delivery failures — water, electricity, roads — are primary voter concerns. 28 dysfunctional municipalities under Section 139 provincial administration as of 2026.`,
  },
  // ── SA Political History ──
  {
    document_name: 'SA Political History 1994-2024',
    document_type: 'history',
    chunk_index: 0,
    chunk_text: `1994: First democratic election. ANC 62.6% under Mandela. Government of National Unity formed. 1999: Thabo Mbeki wins, ANC 66.4%. 2004: ANC 69.7%, peak support. 2007: Polokwane — Zuma defeats Mbeki for ANC presidency. 2008: Mbeki recalled. Motlanthe interim president. 2009: Zuma president, ANC 65.9%. 2012: Marikana massacre — 34 miners killed by SAPS. 2014: ANC 62.1%, Zuma second term. 2015-2016: State capture revelations. Gupta family influence over cabinet appointments exposed. ZumaMustFall protests. DA wins Johannesburg, Tshwane, Nelson Mandela Bay in 2016 local elections. 2017: Ramaphosa defeats Zuma at ANC Nasrec conference by 179 votes. 2018: Zuma resigns as President. Ramaphosa appointed. Zondo Commission begins. 2019: ANC 57.5%, Ramaphosa first full term. 2021: Local elections, ANC drops below 50% for first time to 46%. 2022: Phala Phala scandal — $4 million cash found at Ramaphosa farm. Zondo Commission final report — state capture cost SA economy R500 billion. 2024: ANC 40.2% historic low. DA 21.8%, MK Party 14.6%, EFF 9.5%. GNU formed June 2024.`,
  },
  {
    document_name: 'State Capture and Zondo Commission',
    document_type: 'history',
    chunk_index: 0,
    chunk_text: `Zondo Commission ran 2018-2022. Chief Justice Raymond Zondo presided. Cost approximately R1 billion. Key findings: Gupta family bribed cabinet ministers and captured SOEs including Eskom, Transnet, SAA, PRASA. Jacob Zuma facilitated state capture and failed to cooperate with commission. Eskom: R65 billion in irregular contracts, deliberate sabotage of independent power producers. PRASA: R3.5 billion irregular expenditure, locomotives purchased too tall for SA tunnels. SAA accumulated losses R32 billion. Transnet: R54 billion locomotive contracts with Gupta-linked companies at inflated prices. NPA captured — prosecutions blocked for years. Hawks compromised. SSA used for factional ANC purposes. Recommendations: prosecute implicated individuals; rebuild NPA independence; fix SOE governance; remove cadre deployment. Prosecutions as of 2026: slow. Several accused died before trial. Zuma corruption trial ongoing on 16 counts including racketeering relating to R30 billion arms deal.`,
  },
  {
    document_name: 'GNU Coalition Agreement 2024',
    document_type: 'policy',
    chunk_index: 0,
    chunk_text: `Government of National Unity formed June 2024 after ANC lost majority for first time. GNU members: ANC 159 seats, DA 87 seats, IFP 17 seats, PA 9 seats, FF+ 6 seats, GOOD 2 seats, UDM 3 seats. Outside GNU: MK Party 58 seats, EFF 39 seats. Statement of Intent signed June 2024. Ramaphosa re-elected President. Steenhuisen becomes Agriculture Minister. GNU framework: proportional cabinet representation, consensus decision-making, shared minimum programme. GNU tested by NHI Act implementation, Expropriation Act, ANC-DA differences on BEE, land reform, foreign policy including Russia/Ukraine stance. DA threatens to leave GNU over NHI and BELA Act. GNU stability is central political risk for LGE 2026 — if GNU collapses before elections, both ANC and DA face voter backlash. IFP and PA joined GNU for cabinet access beyond their parliamentary size.`,
  },
  {
    document_name: 'SA Coalition Politics History',
    document_type: 'history',
    chunk_index: 0,
    chunk_text: `SA coalition history: 2016 local elections — ANC lost Johannesburg, Tshwane, Nelson Mandela Bay. DA-led coalitions collapsed repeatedly 2016-2021. 2021 LGE — ANC drops to 46%, coalition chaos. Key lesson: SA coalitions unstable without strong anchor parties and written agreements. DA failed in Johannesburg and Tshwane coalitions — mayors removed by votes of no confidence. ANC-DA GNU is unprecedented. Al Jama-ah won Johannesburg mayoral position with 0.3% of the vote through coalition arithmetic — exposed weaknesses of SA coalition system. Kabelo Gwamanda (Al Jama-ah) became Joburg mayor then removed. Coalition negotiations in metros routinely involve floor-crossing threats, budget hostage-taking, and service delivery paralysis. 508 registered parties as of 2026 — LGE 2026 expected most contested in SA history.`,
  },
  // ── ANC ──
  {
    document_name: 'ANC Policy and Position',
    document_type: 'party_manifesto',
    chunk_index: 0,
    chunk_text: `African National Congress — founded 1912, SA ruling party since 1994. 2024 result: 40.2%, 159 seats, lowest ever. Core 2024 manifesto commitments: accelerate economic growth to 3%+; create 2 million jobs by 2029; National Health Insurance implementation — universal healthcare; Expropriation Act — land reform; BELA Act — scraps Afrikaans as sole language of instruction in state schools; infrastructure investment; fight corruption; rebuild SOEs. Economic ideology: developmental state — government-led growth, not privatisation. Supports BBBEE transformation. ANC tripartite alliance with SACP and COSATU shapes economic policy leftward. ANC NEC (National Executive Committee) is supreme governing body — 86 members. Secretary General: Fikile Mbalula. ANC faces financial crisis: accounts frozen by SARS over R102 million tax debt. Internal factions: Ramaphosa reformist faction vs RET (Radical Economic Transformation) faction aligned with Zuma legacy. January 8 Statement sets annual policy direction.`,
  },
  {
    document_name: 'ANC Policy and Position',
    document_type: 'party_manifesto',
    chunk_index: 1,
    chunk_text: `ANC key policy positions in detail: Land reform — supports Expropriation Act allowing expropriation with nil compensation in specific circumstances; targets 30% land redistribution to black South Africans by 2030; rejects blanket expropriation without compensation as policy. NHI — mandatory national health insurance scheme; private medical aids absorbed over time; opposed by DA, medical profession, and business; NHI Act signed 2024 but implementation contested in courts. BELA Act — Basic Education Laws Amendment Act signed 2024; removes Afrikaans as sole language of instruction in government schools; opposed by FF+, Afrikaans community, some DA members. Cadre deployment — ANC policy of placing party loyalists in state positions; identified by Zondo Commission as root cause of state capture; Ramaphosa maintains limited deployment but reforms governance. ANC LGE 2026 strategy: defend remaining metros, emphasise GNU delivery record, mobilise rural base.`,
  },
  // ── DA ──
  {
    document_name: 'DA Policy and Position',
    document_type: 'party_manifesto',
    chunk_index: 0,
    chunk_text: `Democratic Alliance — founded 2000, official opposition 1999-2024, GNU partner since 2024. 2024 result: 21.8%, 87 seats. Core positions: free market economy; privatisation of SOEs; merit-based employment — oppose race-based BBBEE; property rights — oppose expropriation without compensation; independent judiciary and rule of law; federal governance with strong provincial autonomy; reduce cabinet and government size; opposition to NHI as unaffordable and unconstitutional; opposition to BELA Act as threat to Afrikaans schools. DA governs Western Cape since 2009 — uses it as proof of concept for clean governance. Cape Town consistently ranked best-run municipality in SA. Steenhuisen becomes Agriculture Minister in GNU. DA internal tension: how long to stay in GNU before LGE 2026. Leader: John Steenhuisen (stepping down). Next leader likely Geordin Hill-Lewis. Federal Chair: Helen Zille. DA constituency: historically minorities growing toward urban black professionals.`,
  },
  // ── EFF ──
  {
    document_name: 'EFF Policy and Position',
    document_type: 'party_manifesto',
    chunk_index: 0,
    chunk_text: `Economic Freedom Fighters — founded 2013 by Julius Malema after ANC Youth League expulsion. 2024 result: 9.5%, 39 seats — declined from 11% in 2019. Seven pillars: 1. Expropriation of land without compensation. 2. Nationalisation of mines, banks, and strategic industries. 3. Free quality education, healthcare, houses, sanitation. 4. Massive development of public sector as economic vanguard. 5. Massive protected industrial development. 6. Massive development of African-owned economy. 7. Open, accountable, corrupt-free government. EFF ideology: Pan-Africanism, economic nationalism, socialist redistribution. Rejects GNU — calls ANC-DA coalition betrayal of black majority. EFF operates within constitutional institutions including Constitutional Court for accountability cases. Parliamentary tactics: red overalls and hard hats as uniform; walkouts; confrontational questioning. Key figures: Julius Malema (Commander-in-Chief), Mbuyiseni Ndlozi (Spokesperson). Floyd Shivambu defected to MK Party 2023 — significant blow to EFF credibility and leadership depth.`,
  },
  // ── MK Party ──
  {
    document_name: 'MK Party Policy and Position',
    document_type: 'party_manifesto',
    chunk_index: 0,
    chunk_text: `uMkhonto weSizwe Party — founded December 2023 by Jacob Zuma after ANC suspended him. 2024 result: 14.6%, 58 seats — unprecedented for new party. Strongest in KwaZulu-Natal: 45.9%. Core positions: suspend 1996 Constitution; revert to 1993 Interim Constitution; nationalise Reserve Bank, mines, commercial banks without compensation; expropriation of land without compensation; dissolve current Parliament; abolish property clause; direct presidential elections; restrict citizenship to those born of two SA citizen parents. Refused to join GNU — describes it as illegitimate. MK Party legal battles: IEC barred Zuma from standing as candidate due to criminal record. Floyd Shivambu joined as Secretary General. Military-style internal structure — Zuma as commander. KZN dominance threatens ANC in former stronghold. MK Party and EFF key distinction: MK wants to dismantle constitutional order; EFF wants to weaponise it for radical redistribution. Zuma faces 16-count corruption trial for arms deal.`,
  },
  // ── IFP ──
  {
    document_name: 'IFP Policy and Position',
    document_type: 'party_manifesto',
    chunk_index: 0,
    chunk_text: `Inkatha Freedom Party — founded 1975 by Mangosuthu Buthelezi. Historic Zulu cultural and political organisation. Buthelezi died 2023 aged 95. Current leader: Velenkosini Hlabisa. 2024 result: 3.8%, 17 seats. IFP joined GNU 2024. Core positions: federal system with strong provincial and traditional authority governance; Zulu cultural heritage and Ingonyama Trust protection — King Misuzulu ka Zwelithini land rights; traditional leadership recognition; free market economy with social safety nets; opposition to land expropriation without compensation; strong law enforcement; anti-corruption. IFP base: primarily Zulu-speaking communities in KwaZulu-Natal and Zulu diaspora. Historical violent conflict with ANC in 1980s-90s KZN — thousands killed. Peace since 1994. MK Party direct threat to IFP's KZN base. IFP 2026 target: maintain KZN presence against MK Party.`,
  },
  // ── FF+ ──
  {
    document_name: 'FF+ Policy and Position',
    document_type: 'party_manifesto',
    chunk_index: 0,
    chunk_text: `Freedom Front Plus — founded 1994. Represents Afrikaner and minority community interests. Leader: Pieter Groenewald. 2024 result: 2.4%, 6 seats. FF+ joined GNU 2024. Core positions: federal system — power to provinces and communities; minority rights under Section 185; Afrikaans as equal official language — oppose reduction of Afrikaans in schools and universities; Afrikaner cultural preservation; property rights — strong opposition to expropriation without compensation; privatisation of SOEs; oppose race-based BBBEE — replace with needs-based; death penalty reinstatement; Volkstaat remains long-term aspiration but not active campaign. BELA Act: strongly opposed — attack on Afrikaans schools. Expropriation Act: strongly opposed — threatens farm ownership. FF+ constituency: white Afrikaner farmers, Afrikaans community, conservatives. Western Cape and Northern Cape strength. Cooperates with DA in coalition governments.`,
  },
  // ── COPE ──
  {
    document_name: 'COPE Policy and Position',
    document_type: 'party_manifesto',
    chunk_index: 0,
    chunk_text: `Congress of the People — founded 2008 by breakaway ANC members after Polokwane. Led by Terror Lekota (Mosiuoa Lekota) and Mbhazima Shilowa. Lekota died March 2026 aged 77 — was ANC chairman 1997-2007, Minister of Defence under Mbeki. COPE formed in opposition to Zuma ANC takeover. Peak: 7.4% in 2009. Decline: internal leadership split between Lekota and Shilowa factions destroyed party credibility. 2014: 0.7%. 2024: 0.3%, 2 seats. Current leader: Teboho Loate (acting). COPE outside GNU. Core positions: good governance; anti-corruption; inclusive non-racial democracy; mixed economy with strong private sector; education and healthcare investment; federal system. Lekota's death triggers succession questions and raises existential questions about COPE relevance. Historical significance: first major ANC split — showed ANC could be challenged from within its own liberation movement constituency.`,
  },
  // ── ActionSA ──
  {
    document_name: 'ActionSA Policy and Position',
    document_type: 'party_manifesto',
    chunk_index: 0,
    chunk_text: `ActionSA — founded 2020 by Herman Mashaba after resignation as Johannesburg mayor. 2024 result: 2.2%, 6 seats. Left Multi-Party Charter before 2024 elections. Did not join GNU. Core positions: zero tolerance on illegal immigration — mass deportations, strict border control; anti-corruption — Mashaba brand built on clean governance from Joburg tenure; job creation for South African citizens first; privatisation and competition in energy sector; fix broken municipalities; oppose race-based BBBEE — replace with poverty-based empowerment. ActionSA constituency: urban black and coloured middle class, young professionals, anti-ANC and anti-EFF voters wanting new option. Strong in Johannesburg and Tshwane. Mashaba was Johannesburg mayor 2016-2019 under DA-led coalition — resigned over DA policy differences, specifically Helen Zille's influence. ActionSA 2026 target: city council seats in Gauteng metros.`,
  },
  // ── Rise Mzansi ──
  {
    document_name: 'Rise Mzansi Policy and Position',
    document_type: 'party_manifesto',
    chunk_index: 0,
    chunk_text: `Rise Mzansi — founded 2023 by Songezo Zibi, former Business Day editor. 2024 result: 1.3%, 2 seats. Outside GNU. Core positions: systemic political reform — break dominance of old parties; anti-patronage — end cadre deployment, replace with merit; economic inclusion not through race but reducing poverty and inequality; strong anti-corruption institutions; professional civil service; education quality improvement; reduce cabinet size; electoral reform; local government reform. Rise Mzansi ideology: centrist reformist, evidence-based policy, post-racial framing. Constituency: educated urban professionals, disillusioned ANC and DA voters, young South Africans wanting new politics. Songezo Zibi: journalist background, positioned as intellectual alternative. Rise Mzansi and BOSA compete for same centrist reform voter base. 2026 target: establish local government presence to build governing credibility.`,
  },
  // ── BOSA ──
  {
    document_name: 'BOSA Policy and Position',
    document_type: 'party_manifesto',
    chunk_index: 0,
    chunk_text: `Build One South Africa — founded 2022 by Mmusi Maimane, former DA leader who resigned 2019. 2024 result: 0.5%, 2 seats. Core positions: job creation — a job in every home as central promise; strong anti-corruption; inclusive growth; education quality; healthcare improvement; independent judiciary; oppose illegal immigration; faith-based values informing governance. BOSA ideology: centrist, non-racial, Christian democratic influence from Maimane's background. Maimane: first black DA leader 2015-2019, resigned over party direction under Zille influence. BOSA constituency: religious communities, moderate black professionals, former DA voters uncomfortable with party direction. 2026 target: establish local government credibility. BOSA and Rise Mzansi represent emerging third option centrist space. Both too small currently to govern independently but important as potential coalition kingmakers in tight metro contests.`,
  },
  // ── Patriotic Alliance ──
  {
    document_name: 'Patriotic Alliance Policy and Position',
    document_type: 'party_manifesto',
    chunk_index: 0,
    chunk_text: `Patriotic Alliance — founded 2013 by Gayton McKenzie, former gang member turned social activist. 2024 result: 2.1%, 9 seats. PA joined GNU 2024. Core positions: zero tolerance on illegal immigration — mass deportations, detention centres, SA first immigration policy; war on drugs — treat drug abuse as public health and crime emergency; job creation for SA citizens specifically; housing delivery; anti-gangsterism; reintroduction of death penalty; strong law enforcement. PA ideology: populist, working class, coloured community focus. McKenzie is PA's entire brand — charismatic, plain-speaking, social media savvy. Controversial statements about illegal migrants' rights that other politicians avoid. PA constituency: coloured communities in Western Cape and Northern Cape, working class communities affected by drugs and crime. Strong in Cape Flats. PA in GNU gains cabinet access and influence beyond its size.`,
  },
  // ── ATM ──
  {
    document_name: 'ATM Policy and Position',
    document_type: 'party_manifesto',
    chunk_index: 0,
    chunk_text: `African Transformation Movement — founded 2018 by former ANC members. 2024 result: 0.8%, 2 seats. Outside GNU. Core positions: Pan-Africanism; moral regeneration of society; African spirituality and cultural values in governance; land expropriation without compensation; nationalisation of strategic industries; anti-corruption; opposition to LGBTQ+ rights framed as un-African; strong traditional leadership role in governance. ATM ideology: African nationalist, socially conservative, religious values foundation. Constituency: religious communities, rural traditionalists, voters alienated by both ANC corruption and Western liberal values of DA. Generally supportive of EFF economic positions but more culturally and socially conservative. Small but stable niche party with consistent representation.`,
  },
  // ── ACDP ──
  {
    document_name: 'ACDP Policy and Position',
    document_type: 'party_manifesto',
    chunk_index: 0,
    chunk_text: `African Christian Democratic Party — founded 1993 by Kenneth Meshoe. 2024 result: 0.6%, 3 seats. Outside GNU. Core positions: Christian values as foundation for all governance; opposition to abortion on demand; opposition to same-sex marriage; strong anti-corruption with zero tolerance; free market economy with social safety net; quality education emphasising values and character; anti-drug policies including dagga recriminalisation; strong law enforcement; death penalty for heinous crimes; protection of religious freedoms. ACDP ideology: Christian democratic, socially conservative, morally focused policy. Meshoe: pastor background, one of SA longest-serving party leaders since 1993. ACDP constituency: Christian communities across racial groups, conservative voters, churches. Consistent 3-4 seats over multiple elections — stable small party with deeply loyal base. ACDP cooperates with other opposition parties on anti-corruption and pro-poor issues despite social conservatism.`,
  },
  // ── UDM ──
  {
    document_name: 'UDM Policy and Position',
    document_type: 'party_manifesto',
    chunk_index: 0,
    chunk_text: `United Democratic Movement — founded 1997 by Bantu Holomisa after ANC expulsion for testifying against ANC corruption at TRC. 2024 result: 0.7%, 3 seats. Joined GNU 2024. Core positions: anti-corruption as founding principle — Holomisa's personal brand; non-racialism and national unity; proportional representation electoral reform — argues current system disconnects MPs from voters; voluntary national service for youth employment and discipline; economic development through public-private partnerships; rural development focus; professional civil service. UDM ideology: centre-left, non-racial, governance-focused. Holomisa: former Transkei military leader, consistent anti-corruption voice for 30 years. UDM constituency: Eastern Cape base — former Transkei homeland area. Small but principled party with consistent anti-corruption positioning. Holomisa frequently cited as one of SA's most consistent integrity voices in Parliament.`,
  },
  // ── Al Jama-ah ──
  {
    document_name: 'Al Jama-ah Policy and Position',
    document_type: 'party_manifesto',
    chunk_index: 0,
    chunk_text: `Al Jama-ah — South African Muslim party. Leader Ganief Hendricks. 2024 result: 0.4%, 2 seats. Joined GNU 2024. Notoriously elected Kabelo Gwamanda as Johannesburg mayor 2023 despite party having only 0.3% of the vote — through coalition arithmetic with ANC support. Gwamanda removed by vote of no confidence 2023 after controversy over unpaid debt and qualification questions. Core positions: Islamic values in governance; social justice and poverty alleviation; housing delivery; anti-drugs; community development; pro-Palestine foreign policy. Constituency: South African Muslim community, particularly Cape Malay community in Western Cape and Indian Muslim community in KZN. Al Jama-ah's Johannesburg mayoral episode exposed weaknesses of SA coalition system and led to calls for coalition reform legislation.`,
  },
  // ── GOOD Party ──
  {
    document_name: 'GOOD Party Policy and Position',
    document_type: 'party_manifesto',
    chunk_index: 0,
    chunk_text: `GOOD party — founded 2018 by Patricia de Lille after she resigned as DA leader and Cape Town mayor following DA internal conflict. 2024 result: 0.4%, 2 seats. Joined GNU 2024. Core positions: good governance and accountability; basic income grant (R999 proposed); social justice and poverty alleviation; housing delivery as constitutional right; environmental sustainability; inclusive economy; opposition to corruption. De Lille: former PAC member, anti-apartheid activist, highly experienced politician. GOOD ideology: centre-left, social democratic, community-oriented. De Lille became Minister of Public Works under Ramaphosa before founding GOOD. Constituency: Western Cape coloured communities, Cape Town voters who supported de Lille personally but not DA as party. GOOD small but stable — two seats gives GNU marginal numbers. De Lille seen as pragmatic coalition partner.`,
  },
];

export const STARTER_CHUNK_COUNT = STARTER_CHUNKS.length;

export async function seedStarterKnowledge(supabase?: SupabaseClient): Promise<void> {
  const db = supabase ?? createServiceClient();

  const rows = STARTER_CHUNKS.map((chunk) => ({
    document_name: chunk.document_name,
    document_type: chunk.document_type,
    chunk_index: chunk.chunk_index,
    chunk_text: chunk.chunk_text,
    source_url: null,
    auto_fetched: false,
  }));

  await db.from('knowledge_base').upsert(rows, {
    onConflict: 'document_name,chunk_index',
    ignoreDuplicates: false,
  });
}

export async function searchKnowledgeBase(
  query: string,
  limit: number = 2,
  supabase?: SupabaseClient
): Promise<Array<{ document_name: string; document_type: string; chunk_text: string }>> {
  const db = supabase ?? createServiceClient();

  // Build tsquery from words
  const words = query
    .toLowerCase()
    .replace(/[^\w\s]/g, '')
    .split(/\s+/)
    .filter((w) => w.length > 2);

  if (words.length === 0) return [];

  const tsquery = words.join(' | ');

  const { data, error } = await db
    .from('knowledge_base')
    .select('document_name, document_type, chunk_text')
    .textSearch('chunk_text', tsquery, { type: 'plain', config: 'english' })
    .limit(limit);

  if (error) {
    console.error('[knowledge-loader] FTS error:', error.message);
    return [];
  }

  return (data ?? []) as Array<{ document_name: string; document_type: string; chunk_text: string }>;
}

export function requiresKnowledgeBase(query: string): boolean {
  const lower = query.toLowerCase();
  return TRIGGER_KEYWORDS.some((kw) => lower.includes(kw));
}
