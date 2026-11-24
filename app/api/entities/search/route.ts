import { searchResponse } from '@/lib/entities/search-response';
import { entitySearchFetch } from '@/lib/entities/search-fetch';
import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { getCurrentClientOrThrow, handleAuthError } from '@/lib/auth/get-client';

type EntitySearchRow = {
  id: string;
  name: string;
  type: string;
  slug: string;
  keywords: string[] | null;
  metadata: unknown;
};

function normalizeSearchText(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[-_/]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function metadataRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  }
  return typeof value === 'string' && value.trim().length > 0 ? [value] : [];
}

function entityAliases(entity: EntitySearchRow): string[] {
  const metadata = metadataRecord(entity.metadata);
  return [...new Set([
    ...stringArray(metadata.aliases),
    ...stringArray(metadata.alias),
  ].map((item) => item.trim()).filter(Boolean))].slice(0, 5);
}

function entityDescription(entity: EntitySearchRow): string | null {
  const metadata = metadataRecord(entity.metadata);
  const description = metadata.description ?? metadata.summary ?? metadata.bio;
  return typeof description === 'string' && description.trim().length > 0
    ? description.trim().slice(0, 180)
    : null;
}

export function GET(request: NextRequest) {
  return searchResponse(request.signal, () => read(request));
}

async function read(request: NextRequest) {
  try {
    await getCurrentClientOrThrow(request.signal, entitySearchFetch);
  } catch (err) {
    request.signal.throwIfAborted();
    return handleAuthError(err);
  }

  request.signal.throwIfAborted();
  const q = (request.nextUrl.searchParams.get('q') || '').trim().slice(0, 80);
  if (q.length < 1) return NextResponse.json([]);

  const normalizedQuery = normalizeSearchText(q);
  if (!normalizedQuery) return NextResponse.json([]);

  const db = createServiceClient(entitySearchFetch);
  const { data, error } = await db.rpc('search_canonical_entities', { p_query: normalizedQuery })
    .abortSignal(AbortSignal.any([request.signal, AbortSignal.timeout(2000)]));

  request.signal.throwIfAborted();
  if (error || !Array.isArray(data)) {
    console.error('[entities/search] query failed:', error);
    return NextResponse.json({ error: 'ENTITY_SEARCH_FAILED' }, { status: 500 });
  }

  const results = ((data ?? []) as EntitySearchRow[])
    .map((entity) => {
      const aliases = entityAliases(entity);
      return {
        id: entity.id,
        name: entity.name,
        type: entity.type,
        slug: entity.slug,
        aliases,
        description: entityDescription(entity),

      };
    })
    .slice(0, 10)
    .map((entity) => ({
      id: entity.id,
      name: entity.name,
      type: entity.type,
      slug: entity.slug,
      aliases: entity.aliases,
      description: entity.description,
    }));

  return NextResponse.json(results);
}
