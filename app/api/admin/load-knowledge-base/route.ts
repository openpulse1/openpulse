import { NextRequest, NextResponse } from 'next/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { createServiceClient } from '@/lib/supabase/server';
import { seedStarterKnowledge, loadDocumentFromUrl, STARTER_CHUNK_COUNT } from '@/lib/ai/knowledge-loader';

export const maxDuration = 300;

const KNOWLEDGE_BASE_DOCUMENTS = [
  {
    name: 'POPIA — Protection of Personal Information Act',
    type: 'legislation',
    url: 'https://www.gov.za/sites/default/files/gcis_document/201409/3706726-11act4of2013protectionofpersonalinforcorrect.pdf',
  },
  {
    name: 'ANC 2024 Election Manifesto',
    type: 'party_manifesto',
    url: 'https://www.anc1912.org.za/wp-content/uploads/2024/02/ANC-2024-Elections-Manifesto.pdf',
  },
  {
    name: 'DA 2024 Election Manifesto',
    type: 'party_manifesto',
    url: 'https://cdn.da.org.za/wp-content/uploads/2024/02/16143750/DA-Election-Manifesto-2024.pdf',
  },
  {
    name: 'EFF 2024 Election Manifesto',
    type: 'party_manifesto',
    url: 'https://effonline.org/wp-content/uploads/2024/02/A5-EFF-2024-Manifesto-full-version.pdf',
  },
  {
    name: 'IFP 2024 Election Manifesto',
    type: 'party_manifesto',
    url: 'https://www.ifp.org.za/wp-content/uploads/2024/03/Inkatha-Freedom-Party-2024-Manifesto.pdf',
  },
  {
    name: 'ActionSA 2024 Election Manifesto',
    type: 'party_manifesto',
    url: 'https://www.actionsa.org.za/wp-content/uploads/2024/03/ActionSA-National-Manifesto-2024.pdf',
  },
  {
    name: 'BOSA Jobs Plan 2024',
    type: 'party_manifesto',
    url: 'https://assets.nationbuilder.com/mmusimaimane/pages/296/attachments/original/1706390149/BOSA_JOB_PLAN.pdf',
  },
];

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const supabase = createServiceClient();

  // Seed starter knowledge first (always, as fallback)
  await seedStarterKnowledge(supabase);

  const pdfsLoaded: string[] = [];
  const pdfsFailed: string[] = [];

  // Attempt to load each document
  for (const source of KNOWLEDGE_BASE_DOCUMENTS) {
    const result = await loadDocumentFromUrl(source.url, source.name, source.type, supabase);
    if (result.chunks_loaded > 0) {
      pdfsLoaded.push(`${source.name} (${result.chunks_loaded} chunks)`);
    } else {
      pdfsFailed.push(`${source.name}: ${result.error ?? 'unknown error'}`);
    }
  }

  // Get total chunk count
  const { count } = await supabase
    .from('knowledge_base')
    .select('id', { count: 'exact', head: true });

  return NextResponse.json({
    success: true,
    starter_chunks_seeded: STARTER_CHUNK_COUNT,
    pdfs_attempted: KNOWLEDGE_BASE_DOCUMENTS.length,
    pdfs_loaded: pdfsLoaded,
    pdfs_failed: pdfsFailed,
    total_chunks: count ?? 0,
  });
}
