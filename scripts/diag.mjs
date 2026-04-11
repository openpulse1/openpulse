import { createClient } from '@supabase/supabase-js';
import fs from 'fs';

const envText = fs.readFileSync('/home/lunga/openpulse/.env.local', 'utf8');
const env = Object.fromEntries(
  envText.split('\n').filter(l => l && !l.startsWith('#') && l.includes('=')).map(l => {
    const i = l.indexOf('=');
    return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
  })
);

const url = env.NEXT_PUBLIC_SUPABASE_URL;
const key = env.SUPABASE_SERVICE_ROLE_KEY;
const db = createClient(url, key);

async function run() {
  // Q1: articles tag rate
  const [totalAll, untaggedNull, untaggedEmpty, tagged] = await Promise.all([
    db.from('articles').select('id', { count: 'exact', head: true }),
    db.from('articles').select('id', { count: 'exact', head: true }).is('entity_mentions', null),
    db.from('articles').select('id', { count: 'exact', head: true }).eq('entity_mentions', '[]'),
    db.from('articles').select('id', { count: 'exact', head: true })
      .not('entity_mentions', 'is', null)
      .neq('entity_mentions', '[]'),
  ]);
  console.log('Q1 ARTICLES:');
  console.log('  total_articles:', totalAll.count);
  console.log('  untagged_null :', untaggedNull.count);
  console.log('  untagged_empty:', untaggedEmpty.count);
  console.log('  tagged        :', tagged.count);
  console.log('  match_rate_pct:', totalAll.count ? ((tagged.count / totalAll.count) * 100).toFixed(1) : 0);

  // Q2: sentiment_scores rows
  const ss = await db.from('sentiment_scores').select('id', { count: 'exact', head: true });
  console.log('\nQ2 sentiment_score_rows:', ss.count);

  // Q3: entity_daily_snapshots rows + date range
  const eds = await db.from('entity_daily_snapshots').select('id', { count: 'exact', head: true });
  const edsMin = await db.from('entity_daily_snapshots').select('snapshot_date').order('snapshot_date', { ascending: true }).limit(1);
  const edsMax = await db.from('entity_daily_snapshots').select('snapshot_date').order('snapshot_date', { ascending: false }).limit(1);
  console.log('\nQ3 entity_daily_snapshots:');
  console.log('  snapshot_rows:', eds.count);
  console.log('  min_date     :', edsMin.data?.[0]?.snapshot_date ?? null);
  console.log('  max_date     :', edsMax.data?.[0]?.snapshot_date ?? null);

  // Q4: narrative_shifts rows
  const ns = await db.from('narrative_shifts').select('id', { count: 'exact', head: true });
  console.log('\nQ4 narrative_rows:', ns.count);

  // Q5: social_posts
  const [spTotal, spTagged] = await Promise.all([
    db.from('social_posts').select('id', { count: 'exact', head: true }),
    db.from('social_posts').select('id', { count: 'exact', head: true })
      .not('entity_mentions', 'is', null)
      .neq('entity_mentions', '[]'),
  ]);
  console.log('\nQ5 SOCIAL POSTS:');
  console.log('  total_posts :', spTotal.count);
  console.log('  tagged_posts:', spTagged.count);

  // Q6: Top 10 entities by article count
  const { data: entities } = await db.from('entities').select('id, name').eq('active', true);
  const counts = [];
  for (const e of entities ?? []) {
    const { count } = await db
      .from('articles')
      .select('id', { count: 'exact', head: true })
      .contains('entity_mentions', [{ entity_id: e.id }]);
    counts.push({ name: e.name, count: count ?? 0 });
  }
  counts.sort((a, b) => b.count - a.count);
  console.log('\nQ6 TOP 10 ENTITIES BY ARTICLE COUNT:');
  counts.slice(0, 10).forEach((r, i) => console.log(`  ${String(i+1).padStart(2)}. ${r.name.padEnd(40)} ${r.count}`));

  // Q7: Articles last 7 days — ingested vs tagged
  const sevenDays = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const [ing7, tag7] = await Promise.all([
    db.from('articles').select('id', { count: 'exact', head: true }).gte('created_at', sevenDays),
    db.from('articles').select('id', { count: 'exact', head: true })
      .gte('created_at', sevenDays)
      .not('entity_mentions', 'is', null)
      .neq('entity_mentions', '[]'),
  ]);
  console.log('\nQ7 LAST 7 DAYS:');
  console.log('  ingested_last_7d:', ing7.count);
  console.log('  tagged_last_7d  :', tag7.count);

  // Q8: daily snapshot history
  const { data: recentDates } = await db
    .from('entity_daily_snapshots')
    .select('snapshot_date')
    .order('snapshot_date', { ascending: false })
    .limit(2000);
  const byDate = new Map();
  for (const r of recentDates ?? []) {
    byDate.set(r.snapshot_date, (byDate.get(r.snapshot_date) ?? 0) + 1);
  }
  const days = [...byDate.entries()].sort((a, b) => b[0].localeCompare(a[0])).slice(0, 7);
  console.log('\nQ8 RECENT DAILY SNAPSHOTS (last 7 unique dates):');
  days.forEach(([d, c]) => console.log(`  ${d}: ${c}`));
}

run().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
