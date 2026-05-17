import { NextRequest, NextResponse } from 'next/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { createServiceClient } from '@/lib/supabase/server';
import { isDocumentKnowledgeQuery, searchKnowledgeBaseHybrid } from '@/lib/knowledge/search';

export const maxDuration = 60;

type KnowledgeDebugRow = {
  content?: string | null;
  chunk_text?: string | null;
  source?: string | null;
  document_name?: string | null;
  source_type?: string | null;
  document_type?: string | null;
  chunk_index?: number | null;
};

const CONSTITUTION_CHAPTER_9_TERMS = [
  'Chapter 9',
  'State Institutions Supporting Constitutional Democracy',
  'Public Protector',
  'Human Rights Commission',
  'Auditor-General',
  'Electoral Commission',
  'without fear, favour or prejudice',
];

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[-_/]+/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function contentForRow(row: KnowledgeDebugRow): string {
  return row.content ?? row.chunk_text ?? '';
}

function sourceForRow(row: KnowledgeDebugRow): string {
  return row.source ?? row.document_name ?? '';
}

function sourceTypeForRow(row: KnowledgeDebugRow): string {
  return row.source_type ?? row.document_type ?? '';
}

function matchedTerms(content: string, terms: string[]): string[] {
  const normalizedContent = normalizeText(content);
  return terms.filter((term) => normalizedContent.includes(normalizeText(term)));
}

function debugChunk(row: KnowledgeDebugRow & { similarity?: number; retrieval_method?: string }) {
  const content = contentForRow(row);
  return {
    source: sourceForRow(row),
    source_type: sourceTypeForRow(row),
    chunk_index: row.chunk_index ?? null,
    similarity: typeof row.similarity === 'number' ? row.similarity : null,
    retrieval_method: row.retrieval_method ?? null,
    matched_terms: matchedTerms(content, CONSTITUTION_CHAPTER_9_TERMS),
    content_preview: content.slice(0, 800),
  };
}

async function directConstitutionChapter9Matches() {
  const db = createServiceClient();
  const byKey = new Map<string, KnowledgeDebugRow>();

  for (const term of CONSTITUTION_CHAPTER_9_TERMS) {
    const { data, error } = await db
      .from('knowledge_base')
      .select('content, chunk_text, source, document_name, source_type, document_type, chunk_index')
      .ilike('source', '%Constitution%')
      .ilike('content', `%${term}%`)
      .limit(20);

    if (error) {
      console.error('[debug/knowledge-search] direct Constitution lookup failed', {
        term,
        message: error.message,
      });
      continue;
    }

    for (const row of (data ?? []) as KnowledgeDebugRow[]) {
      const key = `${sourceForRow(row)}:${row.chunk_index ?? 'unknown'}:${contentForRow(row).slice(0, 120)}`;
      if (!byKey.has(key)) byKey.set(key, row);
    }
  }

  return [...byKey.values()].map(debugChunk);
}

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(null, request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const query = request.nextUrl.searchParams.get('q')?.trim() ?? '';
  if (!query) {
    return NextResponse.json({ error: 'Missing q query parameter' }, { status: 400 });
  }

  const isDocumentGroundedQuery = isDocumentKnowledgeQuery(query);
  const searchResponse = await searchKnowledgeBaseHybrid(query, isDocumentGroundedQuery ? 6 : 10);
  const directMatches = await directConstitutionChapter9Matches();

  return NextResponse.json({
    query,
    isDocumentGroundedQuery,
    chunk_count: searchResponse.results.length,
    chunks: searchResponse.results.map(debugChunk),
    retrieval: {
      vector_attempted: searchResponse.vectorAttempted,
      keyword_fallback_used: searchResponse.keywordFallbackUsed,
      source_title_fallback_used: searchResponse.sourceTitleFallbackUsed,
      sources: searchResponse.sources,
    },
    direct_constitution_chapter9_matches: directMatches,
  });
}
