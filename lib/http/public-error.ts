import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';

type ErrorMetadata = {
  name: string;
  code?: string | number;
  status?: string | number;
};

function errorMetadata(cause: unknown): ErrorMetadata {
  if (!cause || typeof cause !== 'object') {
    return { name: typeof cause };
  }

  const record = cause as Record<string, unknown>;
  return {
    name: cause instanceof Error ? cause.name : 'Error',
    code:
      typeof record.code === 'string' || typeof record.code === 'number'
        ? record.code
        : undefined,
    status:
      typeof record.status === 'string' || typeof record.status === 'number'
        ? record.status
        : undefined,
  };
}

/** Returns a stable public error without reflecting backend or provider text. */
export function publicErrorResponse(params: {
  scope: string;
  code: string;
  status?: number;
  cause?: unknown;
  extra?: Record<string, unknown>;
}): NextResponse {
  const requestId = randomUUID();
  const status = params.status ?? 500;

  console.error(`[${params.scope}] request failed`, {
    request_id: requestId,
    ...errorMetadata(params.cause),
  });

  return NextResponse.json(
    {
      success: false,
      error: params.code,
      request_id: requestId,
      ...(params.extra ?? {}),
    },
    {
      status,
      headers: { 'Cache-Control': 'no-store' },
    }
  );
}
