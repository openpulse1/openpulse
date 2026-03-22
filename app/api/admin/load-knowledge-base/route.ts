import { NextRequest, NextResponse } from 'next/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { createServiceClient } from '@/lib/supabase/server';
import { seedStarterKnowledge, loadDocumentFromUrl } from '@/lib/ai/knowledge-loader';

export const maxDuration = 300;

const PDF_SOURCES = [
  {
    name: 'POPIA Act',
    type: 'legislation',
    url: 'https://www.justice.gov.za/inforeg/docs/InfoRegSA-POPIA-act4of2013.pdf',
  },
  {
    name: 'Electoral Act',
    type: 'legislation',
    url: 'https://www.elections.org.za/content/Documents/Legislation/Electoral%20Act%2073%20of%201998.pdf',
  },
  {
    name: 'SA Press Code',
    type: 'press_code',
    url: 'https://www.presscouncil.org.za/Content/Files/PressCodes/SA_Press_Code_2022.pdf',
  },
  {
    name: 'GNU Statement of Intent 2024',
    type: 'policy',
    url: 'https://www.gov.za/sites/default/files/gcis_document/202406/statement-of-intent-gnu.pdf',
  },
  {
    name: 'NDP 2030 Summary',
    type: 'policy',
    url: 'https://www.gov.za/sites/default/files/gcis_document/201409/ndp-2030-our-future-make-it-work.pdf',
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

  // Attempt to load each PDF
  for (const source of PDF_SOURCES) {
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
    starter_chunks_seeded: 4,
    pdfs_attempted: PDF_SOURCES.length,
    pdfs_loaded: pdfsLoaded,
    pdfs_failed: pdfsFailed,
    total_chunks: count ?? 0,
  });
}
