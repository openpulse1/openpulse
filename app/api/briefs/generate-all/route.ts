import { NextRequest, NextResponse } from 'next/server';
import { generateClientBrief } from '@/lib/ai/pdf-brief';
import { createServiceClient } from '@/lib/supabase/server';
import { verifyCronSecret } from '@/lib/auth/cron';

// Cron schedule: 0 23 * * 0 (Sunday at 23:00 SAST)
// Add to vercel.json when Vercel Pro is active:
// { "path": "/api/briefs/generate-all", "schedule": "0 21 * * 0" }
// (21:00 UTC = 23:00 SAST)

export const maxDuration = 300;

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const supabase = createServiceClient();
  const weekEnding = new Date();

  // Load all active clients
  const { data: clients, error } = await supabase
    .from('clients')
    .select('id, name')
    .eq('is_active', true);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  let generated = 0;
  let failed = 0;
  const results: Array<{ client_id: string; client_name: string; success: boolean; error?: string }> = [];

  for (const client of clients ?? []) {
    try {
      await generateClientBrief(client.id, weekEnding, supabase);
      generated++;
      results.push({ client_id: client.id, client_name: client.name, success: true });
    } catch (err) {
      failed++;
      results.push({
        client_id: client.id,
        client_name: client.name,
        success: false,
        error: err instanceof Error ? err.message : 'Unknown error',
      });
    }
  }

  return NextResponse.json({ generated, failed, results });
}

export const POST = GET;
