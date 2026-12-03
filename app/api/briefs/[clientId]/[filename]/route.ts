import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { localBriefStorageError } from '@/lib/storage/brief';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ clientId: string; filename: string }> }
) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const storageError = localBriefStorageError();
  if (storageError) return NextResponse.json({ error: storageError }, { status: 503 });

  const { clientId, filename } = await params;
  const supabase = createServiceClient();
  const storagePath = `${clientId}/${filename}`;

  const { data, error } = await supabase.storage
    .from('briefs')
    .download(storagePath);

  if (error || !data) {
    return NextResponse.json(
      { error: error?.message ?? 'File not found' },
      { status: 404 }
    );
  }

  const buffer = Buffer.from(await data.arrayBuffer());

  return new NextResponse(buffer, {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': String(buffer.length),
    },
  });
}
