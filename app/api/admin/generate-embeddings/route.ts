import { NextRequest, NextResponse } from 'next/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { generateEmbeddingsForAllChunks } from '@/lib/ai/embeddings';
import { publicErrorResponse } from '@/lib/http/public-error';

export const maxDuration = 300;

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const result = await generateEmbeddingsForAllChunks();
    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    return publicErrorResponse({
      scope: 'admin/generate-embeddings',
      code: 'EMBEDDING_GENERATION_FAILED',
      cause: err,
    });
  }
}
