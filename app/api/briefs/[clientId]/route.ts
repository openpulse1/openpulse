import { NextRequest, NextResponse } from 'next/server';
import { getClientBriefs } from '@/lib/ai/pdf-brief';
import { createServiceClient } from '@/lib/supabase/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { localBriefStorageError } from '@/lib/storage/brief';
import { publicErrorResponse } from '@/lib/http/public-error';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ clientId: string }> }
) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const storageError = localBriefStorageError();
  if (storageError) return NextResponse.json({ error: storageError }, { status: 503 });

  const { clientId } = await params;
  const supabase = createServiceClient();

  try {
    const briefs = await getClientBriefs(clientId, supabase);
    return NextResponse.json({ client_id: clientId, briefs });
  } catch (err) {
    return publicErrorResponse({
      scope: 'briefs/list',
      code: 'BRIEF_LOOKUP_FAILED',
      cause: err,
    });
  }
}
