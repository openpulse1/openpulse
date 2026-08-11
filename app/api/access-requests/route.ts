import { auth } from '@clerk/nextjs/server';
import { NextRequest, NextResponse } from 'next/server';
import { readLimitedJsonBody } from '@/lib/ai/agent-request';
import {
  checkAccessRequestAbuse,
  getTrustedClientIp,
} from '@/lib/redis/public-abuse-guard';
import { createServiceClient } from '@/lib/supabase/server';

type AccessRequestInput = {
  name: string;
  email: string;
  organisation: string | null;
  role_title: string | null;
  intended_use: string;
  source: string | null;
};

type ValidationResult =
  | { ok: true; value: AccessRequestInput }
  | { ok: false; error: string };

type EmailNotificationResult =
  | { sent: true }
  | { sent: false; reason: string };

const MAX_ACCESS_REQUEST_BODY_BYTES = 16 * 1024;

function isValidEmail(value: string): boolean {
  if (/\s/u.test(value)) return false;
  const at = value.indexOf('@');
  if (at < 1 || at !== value.lastIndexOf('@')) return false;
  const domain = value.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  return dot > 0 && dot < domain.length - 1;
}

function acceptedResponse() {
  return NextResponse.json(
    { success: true },
    { status: 202, headers: { 'Cache-Control': 'no-store' } }
  );
}

function readStringField(
  body: Record<string, unknown>,
  key: string,
  maxLength: number,
  required: boolean
): { value: string | null; error?: string } {
  const raw = body[key];

  if (raw === undefined || raw === null || raw === '') {
    if (required) return { value: null, error: `${key.toUpperCase()}_REQUIRED` };
    return { value: null };
  }

  if (typeof raw !== 'string') {
    return { value: null, error: `${key.toUpperCase()}_INVALID` };
  }

  const value = raw.trim();
  if (!value && required) {
    return { value: null, error: `${key.toUpperCase()}_REQUIRED` };
  }

  if (value.length > maxLength) {
    return { value: null, error: `${key.toUpperCase()}_TOO_LONG` };
  }

  return { value: value || null };
}

function validateAccessRequest(body: unknown): ValidationResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'INVALID_BODY' };
  }

  const record = body as Record<string, unknown>;
  const name = readStringField(record, 'name', 120, true);
  if (name.error) return { ok: false, error: name.error };

  const email = readStringField(record, 'email', 180, true);
  if (email.error) return { ok: false, error: email.error };
  if (!email.value || !isValidEmail(email.value)) {
    return { ok: false, error: 'EMAIL_INVALID' };
  }

  const organisation = readStringField(record, 'organisation', 180, false);
  if (organisation.error) return { ok: false, error: organisation.error };

  const roleTitle = readStringField(record, 'role_title', 120, false);
  if (roleTitle.error) return { ok: false, error: roleTitle.error };

  const intendedUse = readStringField(record, 'intended_use', 1000, true);
  if (intendedUse.error) return { ok: false, error: intendedUse.error };

  const source = readStringField(record, 'source', 80, false);
  if (source.error) return { ok: false, error: source.error };

  return {
    ok: true,
    value: {
      name: name.value!,
      email: email.value,
      organisation: organisation.value,
      role_title: roleTitle.value,
      intended_use: intendedUse.value!,
      source: source.value,
    },
  };
}

async function sendAdminNotification(params: {
  accessRequest: AccessRequestInput;
  clerkUserId: string | null;
  createdAt: string;
}): Promise<EmailNotificationResult> {
  const resendApiKey = process.env.RESEND_API_KEY;
  if (!resendApiKey) {
    console.warn('[access-requests] RESEND_API_KEY missing; request stored without email notification');
    return { sent: false, reason: 'RESEND_API_KEY_MISSING' };
  }

  const to = process.env.ACCESS_REQUEST_NOTIFY_EMAIL || 'hello@openpulse.co.za';
  const from = process.env.RESEND_FROM_EMAIL || 'OpenPulse <noreply@openpulse.co.za>';
  const { accessRequest, clerkUserId, createdAt } = params;

  let response: Response;
  try {
    response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${resendApiKey}`,
      },
      body: JSON.stringify({
        from,
        to,
        reply_to: accessRequest.email,
        subject: 'New OpenPulse access request',
        text: [
          'New OpenPulse access request',
          '',
          `Name: ${accessRequest.name}`,
          `Email: ${accessRequest.email}`,
          `Organisation: ${accessRequest.organisation ?? 'Not provided'}`,
          `Role title: ${accessRequest.role_title ?? 'Not provided'}`,
          `Intended use: ${accessRequest.intended_use}`,
          `Source: ${accessRequest.source ?? 'Not provided'}`,
          `Signed-in Clerk user id: ${clerkUserId ?? 'Not signed in'}`,
          `Created timestamp: ${createdAt}`,
        ].join('\n'),
      }),
    });
  } catch (err) {
    console.error('[access-requests] Resend request failed:', err instanceof Error ? err.message : String(err));
    return { sent: false, reason: 'RESEND_REQUEST_FAILED' };
  }

  if (!response.ok) {
    const responseBody = await response.text().catch(() => '');
    console.error('[access-requests] Resend notification failed:', {
      status: response.status,
      body: responseBody.slice(0, 1000),
    });
    return { sent: false, reason: 'RESEND_DELIVERY_FAILED' };
  }

  return { sent: true };
}

export async function POST(request: NextRequest) {
  const body = await readLimitedJsonBody(request, MAX_ACCESS_REQUEST_BODY_BYTES);
  if (!body.ok) {
    return NextResponse.json(
      { success: false, error: body.error },
      { status: body.status, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const validation = validateAccessRequest(body.value);
  if (!validation.ok) {
    return NextResponse.json(
      { success: false, error: validation.error },
      { status: 400 }
    );
  }

  validation.value.email = validation.value.email.toLowerCase();

  const abuse = await checkAccessRequestAbuse({
    ip: getTrustedClientIp(request.headers),
    normalizedEmail: validation.value.email,
  });
  if (!abuse.ok) {
    const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
    if (abuse.status === 429) {
      headers['Retry-After'] = String(abuse.retryAfterSeconds);
    }
    return NextResponse.json(
      { success: false, error: abuse.error },
      { status: abuse.status, headers }
    );
  }

  let clerkUserId: string | null = null;
  try {
    const authResult = await auth();
    clerkUserId = authResult.userId ?? null;
  } catch (err) {
    console.error('[access-requests] Clerk auth lookup failed:', err);
  }

  const supabase = createServiceClient();

  let clientId: string | null = null;
  if (clerkUserId) {
    const { data: client, error: clientError } = await supabase
      .from('clients')
      .select('id')
      .eq('clerk_user_id', clerkUserId)
      .maybeSingle();

    if (clientError) {
      console.error('[access-requests] Client lookup failed:', clientError);
    } else {
      clientId = client?.id ?? null;
    }
  }

  const { data, error } = await supabase
    .from('access_requests')
    .insert({
      ...validation.value,
      clerk_user_id: clerkUserId,
      client_id: clientId,
    })
    .select('id, created_at')
    .single();

  if (error || !data) {
    if (error?.code === '23505') {
      return acceptedResponse();
    }
    console.error('[access-requests] Insert failed:', error);
    return NextResponse.json(
      { success: false, error: 'REQUEST_NOT_STORED' },
      { status: 500 }
    );
  }

  try {
    await sendAdminNotification({
      accessRequest: validation.value,
      clerkUserId,
      createdAt: data.created_at,
    });
  } catch (err) {
    console.error('[access-requests] Resend notification failed:', err);
  }

  return acceptedResponse();
}
