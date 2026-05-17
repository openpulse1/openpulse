import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { parsePDF } from '@/lib/knowledge/parse-pdf';
import { chunkText } from '@/lib/knowledge/chunk';
import { embedBatch } from '@/lib/knowledge/embed';
import { storeChunks } from '@/lib/knowledge/store';
import { verifyCronSecret } from '@/lib/auth/cron';

export const runtime = 'nodejs';
export const maxDuration = 300;

function isAuthorized(req: NextRequest): boolean {
  return verifyCronSecret(
    req.headers.get('authorization'),
    req.headers.get('x-cron-secret')
  );
}

export async function POST(req: NextRequest) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const formData = await req.formData();
    const fileField = formData.get('file');
    if (!(fileField instanceof File)) {
      return NextResponse.json({ error: 'No file provided' }, { status: 400 });
    }
    const file = fileField;
    const source = (formData.get('source') as string | null) || 'Unknown Document';
    const sourceType = (formData.get('source_type') as string | null) || 'document';

    console.log(`[knowledge/upload] Processing: ${source} (${file.name}, ${file.size} bytes)`);

    const buffer = Buffer.from(await file.arrayBuffer());
    let parsed;
    try {
      parsed = await parsePDF(buffer);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[knowledge/upload] PDF extraction failed:', {
        source,
        file_name: file.name,
        file_size: file.size,
        error: msg,
      });
      return NextResponse.json({ error: 'PDF_TEXT_EXTRACTION_FAILED' }, { status: 500 });
    }
    console.log(`[knowledge/upload] Parsed: ${parsed.pageCount} pages, ${parsed.text.split(/\s+/).length} words`);

    const chunks = chunkText(parsed.text, 400, 50);
    console.log(`[knowledge/upload] Chunked: ${chunks.length} chunks`);

    console.log(`[knowledge/upload] Embedding ${chunks.length} chunks...`);
    const embeddings = await embedBatch(
      chunks.map((c) => c.text),
      (done, total) => {
        if (done % 10 === 0) console.log(`[knowledge/upload] Embedded ${done}/${total}`);
      }
    );

    const stored = await storeChunks(chunks.map((chunk, i) => ({
      content: chunk.text,
      embedding: embeddings[i],
      source,
      source_type: sourceType,
      chunk_index: chunk.chunkIndex,
      total_chunks: chunk.totalChunks,
      word_count: chunk.wordCount,
    })));

    console.log(`[knowledge/upload] Stored ${stored} chunks for: ${source}`);

    return NextResponse.json({
      success: true,
      source,
      pages: parsed.pageCount,
      chunks: chunks.length,
      stored,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[knowledge/upload] Error:', msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );

  const { data } = await supabase
    .from('knowledge_base')
    .select('source, source_type')
    .order('source');

  return NextResponse.json({ documents: data ?? [] });
}
