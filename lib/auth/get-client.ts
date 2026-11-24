import { auth } from '@clerk/nextjs/server';
import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';

export class AuthError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'AuthError';
    this.status = status;
  }
}

export type CurrentClient = {
  id: string;
  userId: string;
  name: string | null;
  email: string | null;
  plan: string | null;
  entity_limit: number | null;
  is_active: boolean | null;
  status?: string | null;
};

type ClientRow = {
  id: string;
  name?: string | null;
  email?: string | null;
  plan?: string | null;
  entity_limit?: number | null;
  is_active?: boolean | null;
  status?: string | null;
};

type ClientLookupResult = {
  client: ClientRow | null;
  hasStatus: boolean;
};

type SupabaseErrorShape = {
  code?: string;
  message?: string;
  details?: string | null;
  hint?: string | null;
};

function isMissingStatusColumn(error: SupabaseErrorShape): boolean {
  const text = [
    error.code,
    error.message,
    error.details,
    error.hint,
  ].filter(Boolean).join(' ').toLowerCase();

  return text.includes('status') && (
    error.code === '42703' ||
    error.code === 'PGRST204' ||
    text.includes('column') ||
    text.includes('schema cache')
  );
}

async function findClientByClerkUserId(userId: string, signal?: AbortSignal, fetchImpl?: typeof fetch): Promise<ClientLookupResult> {
  const db = createServiceClient(fetchImpl);

  const current = db
    .from('clients')
    .select('id, name, email, plan, entity_limit, is_active, status')
    .eq('clerk_user_id', userId);
  const withStatus = await (signal ? current.abortSignal(signal) : current).maybeSingle();
  signal?.throwIfAborted();

  if (!withStatus.error) {
    return { client: withStatus.data as ClientRow | null, hasStatus: true };
  }

  if (!isMissingStatusColumn(withStatus.error)) {
    console.error('[auth] Client lookup failed:', withStatus.error);
    throw new AuthError(500, 'AUTH_LOOKUP_FAILED');
  }

  const legacy = db
    .from('clients')
    .select('id, name, email, plan, entity_limit, is_active')
    .eq('clerk_user_id', userId);
  const withoutStatus = await (signal ? legacy.abortSignal(signal) : legacy).maybeSingle();
  signal?.throwIfAborted();

  if (withoutStatus.error) {
    console.error('[auth] Client lookup failed:', withoutStatus.error);
    throw new AuthError(500, 'AUTH_LOOKUP_FAILED');
  }

  return { client: withoutStatus.data as ClientRow | null, hasStatus: false };
}

function assertClientAllowed(
  client: ClientRow,
  hasStatus: boolean,
  userId: string
): CurrentClient {
  if (hasStatus) {
    if (client.status === 'pending') {
      throw new AuthError(403, 'PENDING_APPROVAL');
    }
    if (client.status !== 'approved' && client.status !== 'active') {
      throw new AuthError(403, 'ACCESS_DENIED');
    }
    // An explicit deactivation wins over an approved status.
    if (client.is_active === false) {
      throw new AuthError(403, 'ACCESS_DENIED');
    }
  } else {
    if (client.is_active === false) {
      throw new AuthError(403, 'PENDING_APPROVAL');
    }
    if (client.is_active !== true) {
      throw new AuthError(403, 'ACCESS_DENIED');
    }
  }

  return {
    id: client.id,
    userId,
    name: client.name ?? null,
    email: client.email ?? null,
    plan: client.plan ?? null,
    entity_limit: client.entity_limit ?? null,
    is_active: client.is_active ?? null,
    ...(hasStatus ? { status: client.status ?? null } : {}),
  };
}

export async function getCurrentClientOrThrow(signal?: AbortSignal, fetchImpl?: typeof fetch): Promise<CurrentClient> {
  let userId: string | null;

  try {
    ({ userId } = await auth());
  } catch (err) {
    signal?.throwIfAborted();
    console.error('[auth] Clerk auth failed:', err);
    throw new AuthError(401, 'UNAUTHENTICATED');
  }

  signal?.throwIfAborted();
  if (!userId) {
    throw new AuthError(401, 'UNAUTHENTICATED');
  }

  const { client, hasStatus } = await findClientByClerkUserId(userId, signal, fetchImpl);
  if (!client) {
    throw new AuthError(403, 'ONBOARDING_REQUIRED');
  }

  return assertClientAllowed(client, hasStatus, userId);
}

export function handleAuthError(err: unknown): NextResponse {
  if (err instanceof AuthError) {
    return NextResponse.json({ error: err.message }, { status: err.status });
  }

  console.error('[auth] Unexpected auth error:', err);
  return NextResponse.json({ error: 'AUTH_ERROR' }, { status: 500 });
}
