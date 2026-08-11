import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { parsePDF } from '@/lib/knowledge/parse-pdf';
import { chunkText } from '@/lib/knowledge/chunk';
import { embedBatch } from '@/lib/knowledge/embed';
import { storeChunks } from '@/lib/knowledge/store';
import { verifyCronSecret } from '@/lib/auth/cron';
import { publicErrorResponse } from '@/lib/http/public-error';
import {
  MAX_DOCUMENT_CHARACTERS,
  MAX_DOCUMENT_CHUNKS,
  MAX_DOCUMENT_PAGES,
  MAX_REMOTE_DOCUMENT_BYTES,
  MAX_UPLOAD_REQUEST_BYTES,
} from '@/lib/knowledge/limits';

export const runtime = 'nodejs';
export const maxDuration = 300;

function uploadError(error: string, status: number) {
  return NextResponse.json(
    { success: false, error },
    { status, headers: { 'Cache-Control': 'no-store' } }
  );
}

function hasPdfSignature(buffer: Buffer): boolean {
  return buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-';
}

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
    const declaredLength = Number(req.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_REQUEST_BYTES) {
      return uploadError('DOCUMENT_TOO_LARGE', 413);
    }

    const formData = await req.formData();
    const fileField = formData.get('file');
    if (!(fileField instanceof File)) {
      return NextResponse.json({ error: 'No file provided' }, { status: 400 });
    }
    const file = fileField;
    if (file.size > MAX_REMOTE_DOCUMENT_BYTES) {
      return uploadError('DOCUMENT_TOO_LARGE', 413);
    }
    if (file.type && !['application/pdf', 'application/octet-stream'].includes(file.type)) {
      return uploadError('DOCUMENT_TYPE_UNSUPPORTED', 415);
    }

    const sourceField = formData.get('source');
    const sourceTypeField = formData.get('source_type');
    const source = typeof sourceField === 'string' && sourceField.trim()
      ? sourceField.trim()
      : 'Unknown Document';
    const sourceType = typeof sourceTypeField === 'string' && sourceTypeField.trim()
      ? sourceTypeField.trim()
      : 'document';
    if (source.length > 180 || sourceType.length > 80) {
      return uploadError('DOCUMENT_METADATA_INVALID', 400);
    }

    console.log(`[knowledge/upload] Processing: ${source} (${file.name}, ${file.size} bytes)`);

    const buffer = Buffer.from(await file.arrayBuffer());
    if (!hasPdfSignature(buffer)) {
      return uploadError('PDF_SIGNATURE_INVALID', 422);
    }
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
    if (parsed.pageCount > MAX_DOCUMENT_PAGES) {
      return uploadError('DOCUMENT_PAGE_LIMIT_EXCEEDED', 413);
    }
    if (parsed.text.length > MAX_DOCUMENT_CHARACTERS) {
      return uploadError('DOCUMENT_TEXT_LIMIT_EXCEEDED', 413);
    }
    console.log(`[knowledge/upload] Parsed: ${parsed.pageCount} pages, ${parsed.text.split(/\s+/).length} words`);

    const chunks = chunkText(parsed.text, 400, 50);
    if (chunks.length > MAX_DOCUMENT_CHUNKS) {
      return uploadError('DOCUMENT_CHUNK_LIMIT_EXCEEDED', 413);
    }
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
    return publicErrorResponse({
      scope: 'knowledge/upload',
      code: 'KNOWLEDGE_UPLOAD_FAILED',
      cause: err,
    });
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
