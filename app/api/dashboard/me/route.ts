import { NextResponse } from 'next/server';
import { getCurrentClientOrThrow, handleAuthError } from '@/lib/auth/get-client';

export async function GET() {
  try {
    const client = await getCurrentClientOrThrow();

    return NextResponse.json({
      client_id: client.id,
      name: client.name,
      plan: client.plan,
      entity_limit: client.entity_limit,
    });
  } catch (err) {
    return handleAuthError(err);
  }
}
