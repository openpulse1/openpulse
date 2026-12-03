import { NextRequest, NextResponse } from 'next/server';
import { generateClientBrief } from '@/lib/ai/pdf-brief';
import { createServiceClient } from '@/lib/supabase/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { localBriefStorageError } from '@/lib/storage/brief';
import { getISOWeek } from 'date-fns';
import { publicErrorResponse } from '@/lib/http/public-error';

export async function POST(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const storageError = localBriefStorageError();
  if (storageError) return NextResponse.json({ error: storageError }, { status: 503 });

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const clientId = body.client_id as string;
  if (!clientId) {
    return NextResponse.json({ error: 'client_id required' }, { status: 400 });
  }

  const weekEnding = body.week_ending
    ? new Date(body.week_ending as string)
    : new Date();

  const supabase = createServiceClient();

  try {
    const buffer = await generateClientBrief(clientId, weekEnding, supabase);
    const week = getISOWeek(weekEnding);
    const weekLabel = `${weekEnding.getFullYear()}-W${String(week).padStart(2, '0')}`;

    const { data: signedData } = await supabase.storage
      .from('briefs')
      .createSignedUrl(`${clientId}/${weekLabel}.pdf`, 3600);

    return NextResponse.json({
      success: true,
      brief_url: signedData?.signedUrl ?? null,
      client_id: clientId,
      week: weekLabel,
      size_bytes: buffer.length,
    });
  } catch (err) {
    return publicErrorResponse({
      scope: 'briefs/generate',
      code: 'BRIEF_GENERATION_FAILED',
      cause: err,
    });
  }
}
