import { z } from 'zod';
import { NextRequest, NextResponse } from 'next/server';
import { getCurrentClientOrThrow, handleAuthError } from '@/lib/auth/get-client';
import { readLimitedJsonBody } from '@/lib/ai/agent-request';
import { createServiceClient } from '@/lib/supabase/server';

const MAX_DELETE_BODY_BYTES = 4 * 1024;

const deleteAgentDataSchema = z.strictObject({
  confirmation: z.literal('DELETE MY AGENT DATA'),
});

export async function DELETE(request: NextRequest) {
  let client;
  try {
    client = await getCurrentClientOrThrow();
  } catch (error) {
    return handleAuthError(error);
  }

  const body = await readLimitedJsonBody(request, MAX_DELETE_BODY_BYTES);
  if (!body.ok) {
    return NextResponse.json({ error: body.error }, { status: body.status });
  }

  const parsed = deleteAgentDataSchema.safeParse(body.value);
  if (!parsed.success) {
    return NextResponse.json({ error: 'INVALID_REQUEST' }, { status: 400 });
  }

  try {
    const db = createServiceClient();
    const { error } = await db.rpc('delete_client_agent_data', {
      p_client_id: client.id,
    });

    if (error) {
      console.error('[agent/data] deletion failed', { code: error.code ?? 'unknown' });
      return NextResponse.json({ error: 'DELETE_FAILED' }, { status: 500 });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('[agent/data] deletion failed', {
      error_name: error instanceof Error ? error.name : 'unknown',
    });
    return NextResponse.json({ error: 'DELETE_FAILED' }, { status: 500 });
  }
}
