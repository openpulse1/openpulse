import { NextResponse } from 'next/server';
import { getCurrentClientOrThrow, handleAuthError } from '@/lib/auth/get-client';
import { createServiceClient } from '@/lib/supabase/server';

const ELECTION_KEYWORDS = [
  'LGE 2026', 'local government election', 'IEC',
  'electoral commission', 'ward boundary', 'ward councillor',
  'voter registration', 'coalition government',
  'municipal election', 'party list', 'ballot',
];

const POLITICAL_KEYWORDS = [
  'ANC', 'DA', 'EFF', 'IFP', 'MK', 'coalition', 'municipality',
  'municipal', 'ward', 'councillor', 'mayor', 'council',
  'election', 'vote', 'party', 'governance', 'service delivery',
  'budget', 'infrastructure', 'political',
];

const TRUSTED_SOURCES = ['Inside Politics', 'PMG Parliamentary Monitor', 'The Common Sense'];

type IecArticle = {
  id: string;
  title: string | null;
  url: string | null;
  source_name: string | null;
  published_at: string | null;
  created_at: string | null;
};

function normalize(value: string | null | undefined): string {
  return (value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function includesPhrase(text: string, phrase: string): boolean {
  return phrase.length > 0 && (` ${text} `).includes(` ${phrase} `);
}

function hasKeyword(text: string, keywords: string[]): boolean {
  return keywords.some((keyword) => includesPhrase(text, normalize(keyword)));
}

function isTrustedSource(source: string | null): boolean {
  return TRUSTED_SOURCES.includes(source ?? '');
}

async function fetchCandidateArticles(
  supabase: ReturnType<typeof createServiceClient>,
  since: Date,
  limit: number
): Promise<IecArticle[]> {
  const { data } = await supabase
    .from('articles')
    .select('id, title, url, source_name, published_at, created_at')
    .gte('created_at', since.toISOString())
    .neq('platform', 'bluesky')
    .not('source_name', 'eq', 'Bluesky')
    .order('created_at', { ascending: false })
    .limit(limit);

  return (data ?? []) as IecArticle[];
}

export async function GET(request: Request) {
  // Approved-client guard. Authorization runs before request parsing, before the
  // route's service-role data client, and before any route data query: Clerk
  // middleware only proves a session exists, and signup is public, so a pending
  // or unapproved user reaches this handler. getCurrentClientOrThrow creates its
  // own service-role client for the clients lookup; that is the authorization
  // path, not route data access.
  try {
    await getCurrentClientOrThrow();
  } catch (err) {
    return handleAuthError(err);
  }

  const { searchParams } = new URL(request.url);
  const party = searchParams.get('party');
  const province = searchParams.get('province');
  const supabase = createServiceClient();
  const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);

  // Province query: must match province name AND a political keyword
  if (province) {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const provinceTerm = normalize(province);
    const candidates = await fetchCandidateArticles(supabase, thirtyDaysAgo, 120);

    const filtered = candidates.filter((article) => {
      const title = normalize(article.title);
      return includesPhrase(title, provinceTerm) && hasKeyword(title, POLITICAL_KEYWORDS);
    });

    // If no political articles found for province, return general election articles
    if (filtered.length === 0) {
      const fallback = candidates.filter((article) => hasKeyword(normalize(article.title), ELECTION_KEYWORDS));
      return NextResponse.json(fallback.slice(0, 6));
    }

    return NextResponse.json(filtered.slice(0, 6));
  }

  // Party query
  if (party) {
    const partyTerm = normalize(party);
    const partyTokens = partyTerm.split(' ').filter((token) => token.length >= 2);
    const candidates = await fetchCandidateArticles(supabase, fourteenDaysAgo, 120);
    const filtered = candidates.filter((article) => {
      const title = normalize(article.title);
      return includesPhrase(title, partyTerm) || partyTokens.some((token) => includesPhrase(title, token));
    });
    return NextResponse.json(filtered.slice(0, 6));
  }

  // General IEC feed: high-precision keywords + trusted sources
  const data = await fetchCandidateArticles(supabase, fourteenDaysAgo, 160);

  // Client-side filter: must contain election keyword OR be from trusted source
  const filtered = (data || []).filter((article) => {
    if (isTrustedSource(article.source_name)) return true;
    return hasKeyword(normalize(article.title), ELECTION_KEYWORDS);
  });

  return NextResponse.json(filtered.slice(0, 20));
}
