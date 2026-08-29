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
    .toLowerCase()
    .replace(/[-_/]+/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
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
    ...stringArray(entity.keywords),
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

export async function GET(request: NextRequest) {
  try {
    await getCurrentClientOrThrow();
  } catch (err) {
    return handleAuthError(err);
  }

  const q = (request.nextUrl.searchParams.get('q') || '').trim().slice(0, 80);
  if (q.length < 1) return NextResponse.json([]);

  const normalizedQuery = normalizeSearchText(q);
  if (!normalizedQuery) return NextResponse.json([]);

  const db = createServiceClient();
  const { data, error } = await db
    .from('entities')
    .select('id, name, type, slug, keywords, metadata')
    .eq('active', true)
    .order('name', { ascending: true })
    .limit(500);

  if (error) {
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
        searchText: normalizeSearchText([
          entity.name,
          entity.slug,
          ...aliases,
        ].join(' ')),
      };
    })
    .filter((entity) => entity.searchText.includes(normalizedQuery))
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
