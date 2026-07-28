import { NextResponse } from 'next/server';
import { getCurrentClientOrThrow, handleAuthError } from '@/lib/auth/get-client';
import { createServiceClient } from '@/lib/supabase/server';

const PARTY_CONFIG = [
  { abbr: 'ANC', full: 'African National Congress', result_2024: 40.2 },
  { abbr: 'DA', full: 'Democratic Alliance', result_2024: 21.8 },
  { abbr: 'MK', full: 'uMkhonto weSizwe Party', result_2024: 14.6 },
  { abbr: 'EFF', full: 'Economic Freedom Fighters', result_2024: 9.5 },
  { abbr: 'IFP', full: 'Inkatha Freedom Party', result_2024: 3.8 },
  { abbr: 'FF+', full: 'Freedom Front Plus', result_2024: 2.4 },
  { abbr: 'PA', full: 'Patriotic Alliance', result_2024: 2.1 },
  { abbr: 'ActionSA', full: 'ActionSA', result_2024: 2.2 },
  { abbr: 'Rise', full: 'Rise Mzansi', result_2024: 1.3 },
];

const ELECTION_DATES = [
  { date: '2026-02-01', label: 'Voter registration drive begins', passed: true },
  { date: '2026-06-20', label: 'Registration weekend 1 (20-21 June)', passed: false },
  { date: '2026-10-01', label: 'New ward boundaries take effect', passed: false },
  { date: '2026-11-02', label: 'Election window opens', passed: false },
  { date: '2027-01-30', label: 'Deadline: elections must be held by', passed: false },
];

const PROVINCES = [
  { name: 'Western Cape', dominant: 'DA', municipalities: 30, wards: 444 },
  { name: 'Gauteng', dominant: 'ANC', municipalities: 11, wards: 529 },
  { name: 'KwaZulu-Natal', dominant: 'MK Party', municipalities: 54, wards: 762 },
  { name: 'Eastern Cape', dominant: 'ANC', municipalities: 45, wards: 623 },
  { name: 'Limpopo', dominant: 'ANC', municipalities: 27, wards: 490 },
  { name: 'Mpumalanga', dominant: 'ANC', municipalities: 21, wards: 322 },
  { name: 'Free State', dominant: 'ANC', municipalities: 23, wards: 281 },
  { name: 'North West', dominant: 'ANC', municipalities: 22, wards: 285 },
  { name: 'Northern Cape', dominant: 'ANC', municipalities: 32, wards: 188 },
];

export async function GET() {
  // Approved-client guard. Authorization runs before the route's service-role
  // data client and before any route data query: Clerk middleware only proves a
  // session exists, and signup is public, so a pending or unapproved user reaches
  // this handler. getCurrentClientOrThrow creates its own service-role client for
  // the clients lookup; that is the authorization path, not route data access.
  // This route reads entity_daily_snapshots, which is service-role-only at the
  // database layer.
  try {
    await getCurrentClientOrThrow();
  } catch (err) {
    return handleAuthError(err);
  }

  const db = createServiceClient();

  const { data: allEntities } = await db
    .from('entities')
    .select('id, name')
    .eq('type', 'political_party');

  const entityList = allEntities ?? [];

  const parties = await Promise.all(
    PARTY_CONFIG.map(async (config) => {
      const entity = entityList.find((e) =>
        e.name.toLowerCase().includes(config.abbr.toLowerCase()) ||
        e.name.toLowerCase().includes(config.full.toLowerCase()) ||
        config.full.toLowerCase().includes(e.name.toLowerCase())
      );

      let sentiment: number | null = null;
      let trend: 'rising' | 'falling' | 'stable' = 'stable';
      let momentum: number | null = null;
      let article_count_7d = 0;
      let sparkline: Array<{ date: string; score: number }> = [];

      if (entity) {
        const sevenDaysAgoIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
        const sevenDaysAgoDate = sevenDaysAgoIso.split('T')[0];

        const [latestScoreRes, prevScoreRes, snapshotsRes, countRes] = await Promise.all([
          db
            .from('sentiment_scores')
            .select('avg_sentiment, period_end')
            .eq('entity_id', entity.id)
            .eq('source', 'rss')
            .order('period_end', { ascending: false })
            .limit(1)
            .maybeSingle(),
          db
            .from('sentiment_scores')
            .select('avg_sentiment')
            .eq('entity_id', entity.id)
            .eq('source', 'rss')
            .lte('period_end', sevenDaysAgoIso)
            .order('period_end', { ascending: false })
            .limit(1)
            .maybeSingle(),
          db
            .from('entity_daily_snapshots')
            .select('snapshot_date, avg_sentiment')
            .eq('entity_id', entity.id)
            .gte('snapshot_date', sevenDaysAgoDate)
            .order('snapshot_date', { ascending: true }),
          db
            .from('articles')
            .select('id', { count: 'exact', head: true })
            .gte('published_at', sevenDaysAgoIso)
            .neq('platform', 'bluesky')
            .not('source_name', 'eq', 'Bluesky')
            .filter('entity_mentions', 'cs', JSON.stringify([{ entity_id: entity.id }])),
        ]);

        const latestScore = latestScoreRes.data;
        const prevScore = prevScoreRes.data;

        if (latestScore) {
          sentiment = Math.round(Number(latestScore.avg_sentiment) * 100) / 100;
        }
        if (latestScore && prevScore) {
          const delta = Number(latestScore.avg_sentiment) - Number(prevScore.avg_sentiment);
          momentum = Math.round(delta * 100) / 100;
          if (delta > 0.1) trend = 'rising';
          else if (delta < -0.1) trend = 'falling';
        }

        sparkline = (snapshotsRes.data ?? []).map((s: { snapshot_date: string; avg_sentiment: number | string }) => ({
          date: s.snapshot_date,
          score: Number(s.avg_sentiment) || 0,
        }));

        article_count_7d = countRes.count ?? 0;
      }

      return {
        abbr: config.abbr,
        full: config.full,
        entity_id: entity?.id ?? null,
        result_2024: config.result_2024,
        sentiment,
        trend,
        momentum,
        article_count_7d,
        sparkline,
      };
    })
  );

  const windowOpen = new Date('2026-11-02T00:00:00+02:00');
  const now = new Date();
  const diff = windowOpen.getTime() - now.getTime();
  const days = Math.floor(diff / (1000 * 60 * 60 * 24));
  const hours = Math.floor((diff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));

  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const keywords = ['election', 'LGE', 'municipal', 'IEC', 'ward', 'councillor', 'ballot', 'coalition', 'vote'];
  const orFilter = keywords.map((k) => `title.ilike.%${k}%`).join(',');

  const { data: iecArticles } = await db
    .from('articles')
    .select('id, title, url, source_name, published_at')
    .gte('published_at', sevenDaysAgo)
    .neq('platform', 'bluesky')
    .not('source_name', 'eq', 'Bluesky')
    .or(orFilter)
    .order('published_at', { ascending: false })
    .limit(20);

  return NextResponse.json({
    parties,
    days_to_window: days,
    hours_to_window: hours,
    election_dates: ELECTION_DATES,
    provinces: PROVINCES,
    iec_articles: iecArticles || [],
    election_facts: {
      exact_date_set: false,
      window_start: '2 November 2026',
      window_end: '30 January 2027',
      total_wards: 4488,
      total_municipalities: 257,
      registered_voters: '27.6 million',
    },
  });
}
