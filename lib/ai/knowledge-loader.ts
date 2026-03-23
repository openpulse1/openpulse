import type { SupabaseClient } from '@supabase/supabase-js';
import { createServiceClient } from '@/lib/supabase/server';

const TRIGGER_KEYWORDS = [
  'popia', 'electoral', 'manifesto', 'press code', 'constitution',
  'act', 'section', 'regulation', 'legal', 'law', 'compliance',
  'rights', 'obligation', 'history', 'past', 'previous', 'before',
  'historical', '2021', '2024', '2019', 'zuma', 'zondo', 'gnu',
  'election result',
];

export function chunkText(text: string, chunkSize: number = 500): string[] {
  const paragraphs = text.split(/\n\s*\n/);
  const chunks: string[] = [];
  let current = '';
  let currentWordCount = 0;

  for (const paragraph of paragraphs) {
    const trimmed = paragraph.trim();
    if (!trimmed) continue;

    const words = trimmed.split(/\s+/).length;

    if (currentWordCount + words > chunkSize && current.length > 0) {
      chunks.push(current.trim());
      current = '';
      currentWordCount = 0;
    }

    current += (current ? '\n\n' : '') + trimmed;
    currentWordCount += words;
  }

  if (current.trim()) {
    chunks.push(current.trim());
  }

  return chunks;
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
    const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) {
      return { chunks_loaded: 0, error: `HTTP ${response.status} fetching ${url}` };
    }

    const contentType = response.headers.get('content-type') ?? '';

    if (contentType.includes('application/pdf') || url.endsWith('.pdf')) {
      const arrayBuffer = await response.arrayBuffer();
      const { PDFParse } = await import('pdf-parse');
      const parser = new PDFParse({ data: new Uint8Array(arrayBuffer) });
      const textResult = await parser.getText();
      text = textResult.text;
    } else {
      const html = await response.text();
      // Strip HTML tags to extract readable text
      text = html
        .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/\s+/g, ' ')
        .trim();
    }
  } catch (err) {
    return { chunks_loaded: 0, error: `Failed to fetch/parse ${url}: ${err instanceof Error ? err.message : String(err)}` };
  }

  if (!text || text.length < 50) {
    return { chunks_loaded: 0, error: `No meaningful text extracted from ${url}` };
  }

  const chunks = chunkText(text);

  // Delete existing chunks for this document
  await db
    .from('knowledge_base')
    .delete()
    .eq('document_name', documentName);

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
    return { chunks_loaded: 0, error: `DB insert failed: ${error.message}` };
  }

  return { chunks_loaded: chunks.length };
}

const STARTER_CHUNKS = [
  {
    document_name: 'POPIA Summary',
    document_type: 'legislation',
    chunk_text: 'POPIA (Protection of Personal Information Act 4 of 2013) applies to any person processing personal information in South Africa. Key obligations: process information lawfully and minimally; appoint an Information Officer; register with the Information Regulator at inforeg.org.za; notify data subjects and the Regulator within 72 hours of a security compromise; implement reasonable security safeguards. Penalties up to R10 million or 10 years imprisonment. Data subjects have rights to access, correction, and deletion of their personal information.',
  },
  {
    document_name: 'SA Press Code Summary',
    document_type: 'press_code',
    chunk_text: 'The South African Press Code (2022) applies to PCSA members. Key provisions: news must be accurate and in context; distinguish clearly between news and opinion; provide right of reply to parties facing serious allegations before publication; respect privacy except where public interest justifies intrusion. Complaints go to the Press Ombudsman. Remedies include corrections, apologies, and right-of-reply. Does not apply to social media users or non-PCSA members.',
  },
  {
    document_name: 'LGE 2026 Context',
    document_type: 'history',
    chunk_text: 'South Africa LGE 2026 election window: 2 November 2026 to 30 January 2027. Date proclaimed by CoGTA minister Velenkosini Hlabisa. 2021 LGE results: ANC 46%, DA 22%, EFF 10%, ActionSA 2%, IFP 3%. ANC lost majority in Johannesburg, Tshwane, Ekurhuleni metros. Key 2026 issues: coalition stability, MDB ward demarcation changes, voter registration, service delivery, GNU impact on party support. IEC chairperson: Mosotho Moepya.',
  },
  {
    document_name: 'SA Political History 2019-2024',
    document_type: 'history',
    chunk_text: 'Key SA political events: 2019 general election — ANC 57%, DA 21%, EFF 11%. Ramaphosa consolidates power after Zuma era. 2021 local elections — ANC drops to 46%, first time below 50%. Coalition chaos in metros. 2022 Phala Phala scandal — Ramaphosa nearly removed, survives Section 89 panel. Zondo Commission findings released — state capture cost SA R500 billion. 2024 general election — ANC 40%, DA 22%, MK Party 15% (new party, Zuma), EFF 10%. First time ANC below 50% nationally. Government of National Unity formed June 2024 — ANC + DA + IFP + others. Steenhuisen (DA) becomes Agriculture Minister.',
  },
  {
    document_name: 'FF+ 2024 Position Summary',
    document_type: 'party_manifesto',
    chunk_text: 'Freedom Front Plus 2024: minority rights, Afrikaner cultural preservation, federalism, property rights, opposition to expropriation without compensation, language rights for Afrikaans, privatisation of SOEs, opposition to race-based BEE. Member of GNU 2024. Leader: Pieter Groenewald. 2024 result: 6 seats. Core constituency: Afrikaner and minority communities.',
  },
  {
    document_name: 'MK Party 2024 Position Summary',
    document_type: 'party_manifesto',
    chunk_text: 'uMkhonto weSizwe Party founded December 2023 by Jacob Zuma. Positions: suspend Constitution, revert to Interim Constitution; nationalise Reserve Bank, mines, banks without compensation; expropriation without compensation; dissolve Parliament. Won 14.6% in 2024, 58 seats, third largest party. Dominant in KwaZulu-Natal with 45.9%. Refused to join GNU. Leaders: Jacob Zuma, Jabulani Khumalo.',
  },
  {
    document_name: 'Patriotic Alliance 2024 Position Summary',
    document_type: 'party_manifesto',
    chunk_text: 'Patriotic Alliance founded by Gayton McKenzie. Core constituency: coloured communities, working class. Positions: zero tolerance on illegal immigration, mass deportations, anti-drug campaigns, jobs for SA citizens first, reintroduction of death penalty. Joined GNU 2024. 2024 result: 9 seats. Strong in Western Cape and Northern Cape.',
  },
  {
    document_name: 'GNU Coalition Agreement 2024',
    document_type: 'policy',
    chunk_text: 'Government of National Unity formed June 2024 after ANC lost majority for first time. GNU members: ANC 159 seats, DA 87 seats, IFP 17 seats, PA 9 seats, FF+ 6 seats, GOOD 2 seats, UDM 3 seats. Outside GNU: MK Party 58 seats, EFF 39 seats. Statement of Intent signed June 2024. Ramaphosa re-elected President. Steenhuisen becomes Agriculture Minister. GNU tested by NHI Act, Expropriation Act, ANC-DA policy differences on BEE, land reform, foreign policy.',
  },
  {
    document_name: 'SA Coalition Politics History',
    document_type: 'history',
    chunk_text: 'SA coalition history: 2016 local elections — ANC lost Johannesburg, Tshwane, Nelson Mandela Bay. DA-led coalitions collapsed repeatedly 2016-2021. 2021 LGE — ANC drops to 46%, first time below 50%. Metro coalition chaos. 2024 — ANC at 40%, GNU formed. Key lesson: SA coalitions are unstable without strong anchor parties. DA has failed in Johannesburg and Tshwane coalitions. ANC-DA GNU is unprecedented. LGE 2026 expected to be most contested election in SA history with 508 registered parties.',
  },
];

export const STARTER_CHUNK_COUNT = STARTER_CHUNKS.length;

export async function seedStarterKnowledge(supabase?: SupabaseClient): Promise<void> {
  const db = supabase ?? createServiceClient();

  for (const chunk of STARTER_CHUNKS) {
    // Upsert by document_name + chunk_index 0
    const { data: existing } = await db
      .from('knowledge_base')
      .select('id')
      .eq('document_name', chunk.document_name)
      .eq('chunk_index', 0)
      .single();

    if (existing) continue;

    await db.from('knowledge_base').insert({
      document_name: chunk.document_name,
      document_type: chunk.document_type,
      chunk_index: 0,
      chunk_text: chunk.chunk_text,
      source_url: null,
      auto_fetched: false,
    });
  }
}

export async function searchKnowledgeBase(
  query: string,
  limit: number = 3,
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
