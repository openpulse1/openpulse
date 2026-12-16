/** New timers are opt-in independently of host-level Disabled settings. */
export const JOBS = [
  { name: 'narrativeTimer', setting: 'NARRATIVE_TIMER_ENABLED', schedule: '0 10 */2 * * *', route: '/api/narrative/detect' },
  { name: 'alertsTimer', setting: 'ALERTS_TIMER_ENABLED', schedule: '0 40 */2 * * *', route: '/api/alerts/evaluate' },
  { name: 'snapshotsTimer', setting: 'SNAPSHOTS_TIMER_ENABLED', schedule: '0 55 21 * * *', route: '/api/cron/daily-snapshots' },
  { name: 'scrapersTimer', setting: 'SCRAPERS_TIMER_ENABLED', schedule: '0 20 */6 * * *', route: '/api/ingest/scrapers' },
  { name: 'keywordTimer', setting: 'KEYWORD_TIMER_ENABLED', schedule: '0 5 * * * *', route: '/api/classify/keyword' },
  { name: 'sentimentTimer', setting: 'SENTIMENT_TIMER_ENABLED', schedule: '0 25 * * * *', route: '/api/sentiment/process' },
  { name: 'pmgTimer', setting: 'PMG_TIMER_ENABLED', schedule: '0 0 14 * * *', route: '/api/ingest/pmg' },
  { name: 'officialDocumentsTimer', setting: 'OFFICIAL_DOCUMENTS_TIMER_ENABLED', schedule: '0 35 */6 * * *', route: '/api/ingest/official-documents' },
  { name: 'briefsTimer', setting: 'BRIEFS_TIMER_ENABLED', schedule: '0 0 21 * * 0', route: '/api/briefs/generate-all' },
  { name: 'youtubeTimer0', setting: 'YOUTUBE_TIMER_ENABLED', schedule: '0 0 13 * * *', route: '/api/ingest/youtube?shards=4&shard=0' },
  { name: 'youtubeTimer1', setting: 'YOUTUBE_TIMER_ENABLED', schedule: '0 12 13 * * *', route: '/api/ingest/youtube?shards=4&shard=1' },
  { name: 'youtubeTimer2', setting: 'YOUTUBE_TIMER_ENABLED', schedule: '0 24 13 * * *', route: '/api/ingest/youtube?shards=4&shard=2' },
  { name: 'youtubeTimer3', setting: 'YOUTUBE_TIMER_ENABLED', schedule: '0 36 13 * * *', route: '/api/ingest/youtube?shards=4&shard=3' },
  { name: 'entityArticlesTimer', setting: 'ENTITY_DISCOVERY_TIMER_ENABLED', schedule: '0 */2 * * * *', route: '/api/cron/entity-discovery/scan?source=articles' },
  { name: 'entityDocumentsTimer', setting: 'ENTITY_DISCOVERY_TIMER_ENABLED', schedule: '20 */2 * * * *', route: '/api/cron/entity-discovery/scan?source=knowledge_chunks' },
  { name: 'entityParliamentTimer', setting: 'ENTITY_DISCOVERY_TIMER_ENABLED', schedule: '40 */2 * * * *', route: '/api/cron/entity-discovery/scan?source=pmg_content' },
  { name: 'entityDirectoryTimer', setting: 'ENTITY_DISCOVERY_TIMER_ENABLED', schedule: '0 10 2 * * *', route: '/api/cron/entity-discovery' },
  { name: 'knowledgeIndexSync', setting: 'KNOWLEDGE_INDEX_ENABLED', schedule: '0 */15 * * * *', route: '/api/cron/knowledge-index?mode=sync' },
  { name: 'knowledgeIndexReconcile', setting: 'KNOWLEDGE_INDEX_ENABLED', schedule: '0 40 0 * * *', route: '/api/cron/knowledge-index?mode=reconcile' },
] as const;

export function enabledJobs(env: Record<string, string | undefined>) {
  return JOBS.filter((job) => env[job.setting] === 'true');
}
