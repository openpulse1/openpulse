import type { AgentRequestScope } from '@/lib/ai/agent-request-scope';
// OpenPulse Type Definitions

// ============================================================
// Enums
// ============================================================

export type EntityType = 'political_party' | 'company' | 'person' | 'industry';

export type ContentSource = 'rss' | 'bluesky' | 'youtube' | 'reddit' | 'twitter' | 'tiktok';

export type ClassifierStage = 'unprocessed' | 'no_match' | 'keyword' | 'llm' | 'failed';

export type AlertType = 'sentiment_spike' | 'volume_spike' | 'narrative_shift' | 'threshold_breach';

export type AlertConditionType =
  | 'sentiment_below'
  | 'sentiment_above'
  | 'volume_spike'
  | 'volume_drop'
  | 'narrative_shift'
  | 'new_cooccurrence'
  | 'source_credibility_drop';

export type DeliveryStatus = 'pending' | 'sent' | 'failed' | 'suppressed';

export type ClientPlan = 'tier1' | 'tier2' | 'tier3';

export type ShiftType =
  | 'spike_negative'
  | 'spike_positive'
  | 'reversal_positive'
  | 'reversal_negative'
  | 'sustained_decline'
  | 'sustained_recovery';

export type AlertSeverity = 'low' | 'medium' | 'high' | 'critical';

export type IssueCategory =
  | 'electricity'
  | 'water'
  | 'crime'
  | 'housing'
  | 'land'
  | 'unemployment'
  | 'economy';

// ============================================================
// Core Interfaces
// ============================================================

export interface EntityMention {
  entity_id: string;
  sentiment_score: number; // -1 to 1
  confidence: number;      // 0 to 1
}

export interface Entity {
  id: string;
  name: string;
  slug: string;
  type: EntityType;
  keywords: string[];
  metadata: Record<string, unknown>;
  active: boolean;
  created_at: string;
  updated_at: string;
}

/** Mirrors the rss_feeds_lifecycle_state_valid check constraint. */
export type FeedLifecycleState =
  | 'candidate'
  | 'probation'
  | 'active'
  | 'manual_disabled'
  | 'auto_retired'
  | 'quarantined';

/** States in which a feed is fetched by the scheduled run. */
export const SERVING_LIFECYCLE_STATES: readonly FeedLifecycleState[] = ['active', 'probation'];

export interface RssFeed {
  id: string;
  name: string;
  url: string;
  source_tier: number;
  active: boolean;
  last_fetched_at: string | null;
  fetch_interval_minutes: number;
  error_count: number;
  last_error: string | null;
  circuit_breaker_tripped_at: string | null;
  reset_cycle_count: number | null;
  /** Source of truth for whether a feed serves. `active` is the compatibility
   *  column and the database constrains the two to agree. */
  lifecycle_state: FeedLifecycleState;
  lifecycle_reason: string | null;
  lifecycle_changed_at: string;
  lifecycle_actor: string;
  /** Consecutive successful scheduled fetches while on probation. Reset by any
   *  source-local failure and by the start of a new breaker cycle. */
  probation_success_count: number;
  metadata: Record<string, unknown>;
  credibility_tier: number;
  political_lean: number;
  source_weight: number;
  created_at: string;
  updated_at: string;
}

export interface Article {
  id: string;
  url: string;
  url_hash: string;
  title: string;
  content: string | null;
  summary: string | null;
  author: string | null;
  published_at: string | null;
  source_feed_id: string | null;
  source_name: string | null;
  source_tier: number | null;
  platform: string | null;
  entity_mentions: EntityMention[];
  dominant_themes: string[];
  issue_categories: string[];
  classifier_stage: ClassifierStage;
  classifier_confidence: number | null;
  model_used: string | null;
  /** Phase A geographic tagging. Column added by 20260705004827. */
  province_tags: string[];
  processing_error: string | null;
  retry_count: number;
  last_retry_at: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface SocialPost {
  id: string;
  platform: ContentSource;
  platform_id: string;
  url: string | null;
  content: string;
  author_handle: string | null;
  author_display_name: string | null;
  author_bio: string | null;
  author_location: string | null;
  engagement_metrics: Record<string, unknown>;
  entity_mentions: EntityMention[];
  dominant_themes: string[];
  issue_categories: string[];
  classifier_stage: ClassifierStage;
  classifier_confidence: number | null;
  model_used: string | null;
  processing_error: string | null;
  retry_count: number;
  last_retry_at: string | null;
  posted_at: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface YoutubeVideo {
  id: string;
  video_id: string;
  url: string;
  title: string;
  channel_name: string | null;
  channel_id: string | null;
  description: string | null;
  transcript: string | null;
  transcript_source: string | null;
  duration_seconds: number | null;
  view_count: number | null;
  like_count: number | null;
  comment_count: number | null;
  entity_mentions: EntityMention[];
  dominant_themes: string[];
  issue_categories: string[];
  classifier_stage: ClassifierStage;
  classifier_confidence: number | null;
  model_used: string | null;
  processing_error: string | null;
  retry_count: number;
  last_retry_at: string | null;
  published_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SentimentScore {
  id: string;
  entity_id: string;
  source: ContentSource;
  period_start: string;
  period_end: string;
  avg_sentiment: number;
  median_sentiment: number | null;
  min_sentiment: number | null;
  max_sentiment: number | null;
  avg_confidence: number;
  sample_count: number;
  weight: number;
  dominant_themes: string[];
  issue_categories: string[];
  created_at: string;
}

export interface TemporalBaseline {
  id: string;
  entity_id: string;
  source: ContentSource;
  baseline_window_days: number;
  avg_sentiment: number;
  std_sentiment: number;
  avg_volume: number;
  std_volume: number;
  stddev_score: number;
  shift_threshold: number;
  computed_at: string;
}

export interface Client {
  id: string;
  name: string;
  email: string;
  plan: ClientPlan;
  is_active: boolean;
  entity_limit: number;
  created_at: string;
  metadata: Record<string, unknown>;
}

export interface Alert {
  id: string;
  entity_id: string;
  alert_type: AlertType;
  severity: AlertSeverity;
  title: string;
  description: string | null;
  metric_value: number | null;
  threshold_value: number | null;
  source: ContentSource | null;
  acknowledged: boolean;
  acknowledged_at: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  // Client alert config fields
  client_id: string | null;
  alert_name: string;
  condition_type: AlertConditionType;
  window_hours: number;
  is_active: boolean;
  delivery_email: string | null;
  delivery_webhook: string | null;
  last_triggered_at: string | null;
  trigger_count: number;
  cooldown_minutes: number;
}

export interface AlertEvent {
  id: string;
  alert_id: string;
  entity_id: string;
  triggered_at: string;
  condition_type: string;
  threshold_value: number;
  actual_value: number;
  narrative_context: string | null;
  article_count: number | null;
  delivery_status: DeliveryStatus;
  delivery_error: string | null;
  metadata: Record<string, unknown>;
}

export interface AlertResult {
  alert_id: string;
  entity_id: string;
  condition_type: string;
  triggered: boolean;
  actual_value: number;
  threshold_value: number;
  event_id?: string;
}

export interface CreateAlertParams {
  client_id: string;
  entity_id: string;
  alert_name: string;
  condition_type: AlertConditionType;
  threshold_value: number;
  window_hours?: number;
  cooldown_minutes?: number;
  delivery_email?: string;
  delivery_webhook?: string;
  severity?: AlertSeverity;
}

export interface NarrativeShift {
  id: string;
  entity_id: string;
  detected_at: string;
  shift_type: ShiftType;
  magnitude: number;
  baseline_score: number;
  current_score: number;
  narrative_tag: string | null;
  source_count: number;
  sample_article_ids: string[];
  is_active: boolean;
  resolved_at: string | null;
  metadata: Record<string, unknown>;
}

// ============================================================
// Co-occurrence / Relational Sentiment Types
// ============================================================

export type RelationshipType =
  | 'allied'
  | 'opposed'
  | 'neutral'
  | 'attacking'
  | 'defending'
  | 'compared'
  | 'coalition'
  | 'competitive';

export type EntityRole = 'actor' | 'target' | 'mentioned';

export interface EntityCooccurrence {
  id: string;
  source_id: string;
  source_type: string;
  entity_a_id: string;
  entity_b_id: string;
  entity_a_role: EntityRole;
  entity_b_role: EntityRole;
  relationship_type: RelationshipType;
  article_sentiment: number;
  entity_a_sentiment: number;
  entity_b_sentiment: number;
  detected_at: string;
  metadata: Record<string, unknown>;
}

export interface EntityRelationshipSummary {
  entity_a_id: string;
  entity_b_id: string;
  co_occurrence_count: number;
  avg_relationship_sentiment: number;
  dominant_relationship_type: RelationshipType;
  last_seen: string;
  first_seen: string;
}

export interface RelationshipClassification {
  relationship_type: RelationshipType;
  entity_a_sentiment: number;
  entity_b_sentiment: number;
  entity_a_role: EntityRole;
  entity_b_role: EntityRole;
  confidence: number;
}

export interface CooccurrenceResult {
  entity_a_id: string;
  entity_b_id: string;
  relationship_type: RelationshipType;
  entity_a_sentiment: number;
  entity_b_sentiment: number;
  entity_a_role: EntityRole;
  entity_b_role: EntityRole;
  confidence: number;
}

export interface EntityRelationship {
  entity_id: string;
  entity_name: string;
  co_occurrence_count: number;
  avg_relationship_sentiment: number;
  dominant_relationship_type: RelationshipType;
  last_seen: string;
}

export interface RelationshipMatrix {
  entity_ids: string[];
  entity_names: string[];
  scores: number[][];
  relationship_types: string[][];
}

// ============================================================
// AI Pipeline Interfaces
// ============================================================

export interface EntityContext {
  entity_id: string;
  name: string;
  keywords: string[];
}

export interface SentimentResult {
  entity_mentions: EntityMention[];
  dominant_themes: string[];       // max 5
  issue_categories: string[];
  classifier_confidence: number;
  model_used: string;
  cached: boolean;
}

// ============================================================
// Ingestion Interfaces
// ============================================================

export interface RssItem {
  title: string;
  url: string;
  content: string | null;
  author: string | null;
  published_at: string | null;
  source_feed_id: string;
  source_name: string;
  source_tier: number;
}

export interface BlueskyPost {
  platform_id: string;
  content: string;
  author_handle: string;
  author_display_name: string | null;
  author_bio: string | null;
  posted_at: string;
  url: string;
}

export interface JetstreamMessage {
  did: string;
  time_us: number;
  kind: 'commit' | 'identity' | 'account';
  commit?: {
    rev: string;
    operation: 'create' | 'update' | 'delete';
    collection: string;
    rkey: string;
    record?: {
      text?: string;
      langs?: string[];
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
}

export interface BlueskyFilterStats {
  total_received: number;
  stage1_keyword_passed: number;
  stage2_geo_passed: number;
  stage3_lang_passed: number;
  posts_saved: number;
}

// ============================================================
// Database Insert Types (omit auto-generated fields)
// ============================================================

// ============================================================
// Scraper Types
// ============================================================

export type ScraperSourceType = 'iec_scrape' | 'siu_scrape' | 'pp_scrape' | 'agsa_scrape' | 'saps_scrape';

export interface ScraperConfig {
  name: string;
  source_type: ScraperSourceType;
  feed_name: string;
  listing_url: string;
  article_url_prefix: string;
  selectors: {
    article_links: string;
    title: string;
    body: string;
    date: string;
  };
  redis_prefix: string;
  dedup_ttl_hours: number;
}

export interface ScrapeResult {
  source: string;
  articles_found: number;
  articles_matched: number;
  articles_saved: number;
  errors: string[];
  duration_ms: number;
}

export type EntityInsert = Omit<Entity, 'id' | 'created_at' | 'updated_at'>;
export type ArticleInsert = Omit<Article, 'id' | 'created_at' | 'updated_at'>;
export type SocialPostInsert = Omit<SocialPost, 'id' | 'created_at' | 'updated_at'>;
export type YoutubeVideoInsert = Omit<YoutubeVideo, 'id' | 'created_at' | 'updated_at'>;
export type AlertInsert = Omit<Alert, 'id' | 'created_at'>;

// ============================================================
// PDF Brief Types
// ============================================================

export interface EntityBriefData {
  entity: Entity;
  sentiment: import('@/lib/ai/sentiment').WeightedSentimentResult;
  trajectory: import('@/lib/ai/sentiment').SentimentTrajectory;
  narrativeShifts: NarrativeShift[];
  topCooccurrences: EntityRelationship[];
  alertEvents: AlertEvent[];
  topArticles: Article[];
}

export interface BriefContent {
  client: Client;
  weekEndingDate: Date;
  executiveSummary: string;
  entitySections: EntityBriefData[];
  alertSummary: AlertEvent[];
  narrativeTimeline: NarrativeShift[];
  topArticles: Article[];
  methodology: string;
}

export interface BriefFile {
  filename: string;
  path: string;
  signedUrl: string;
  weekEnding: string;
  createdAt: string;
}

// ============================================================
// Agent Types
// ============================================================

export interface AgentWatchlistEntity {
  entity_id: string;
  entity_name: string;
  weighted_score: number;
  raw_score: number;
  trend: 'rising' | 'falling' | 'stable';
  active_narratives: string[];
  top_sources: string[];
}

export interface AgentContext {
  client: { id: string; name: string; plan: string };
  client_memory: Array<{ memory_key: string; memory_value: string }>;
  pinned_article?: {
    found: boolean;
    id: string;
    label: string;
    title?: string | null;
    source_name?: string | null;
    platform?: string | null;
    published_at?: string | null;
    created_at?: string | null;
    url?: string | null;
    content_snippet?: string | null;
    entity_mentions?: string[];
    safe_metadata?: string[];
    transcript_note?: string | null;
  } | null;
  /** Calendar day in Africa/Johannesburg. context_window_date is UTC-derived
   *  and disagrees with this for the first two hours of every SAST day. */
  context_window_date_sast?: string;
  query_time_window?: '24h' | '48h' | '7d' | 'latest' | 'historical_fallback';
  query_time_window_start?: string | null;
  latest_timestamp_used?: string | null;
  watchlist: AgentWatchlistEntity[];
  recent_alerts: Array<{
    alert_name?: string | null;
    entity_name: string;
    condition_type: string;
    actual_value: number;
    threshold_value: number;
    triggered_at: string;
  }>;
  top_articles: Array<{
    /** Stable identity for cross-section de-duplication. Never rendered. */
    id?: string | null;
    title: string;
    source: string;
    source_type: string;
    platform?: string | null;
    published_at: string | null;
    created_at?: string | null;
    category?: string | null;
    url?: string | null;
    sentiment_score: number;
    entity_names: string[];
    entity_mentions: string[];
    /** Bounded excerpt of ALREADY-STORED text. Feed content is frequently a
     *  short teaser, so this is never a full article and must not be described
     *  as one. Null when nothing was stored. */
    excerpt?: string | null;
    excerpt_truncated?: boolean;
    /** Length of the STORED body this excerpt was cut from, in characters.
     *  Carried so diagnostics can report how much of the stored text actually
     *  reached the prompt without ever logging the text itself. */
    excerpt_source_chars?: number;
    /** True when this article was retrieved because it matches the question's
     *  own terms, rather than only because it is recent. A weak signal on its
     *  own: it means a conjunction of substrings matched somewhere. */
    question_relevant?: boolean;
    /** How strongly the article is ABOUT a province the question named, judged
     *  from the headline and opening paragraph rather than from tags. 'none'
     *  when the question named no province. */
    geo_focus?: 'primary' | 'shared' | 'incidental' | 'none';
    /** Title-weighted lexical overlap with the question's terms. A score, not a
     *  flag, so weak and strong matches can be told apart. */
    relevance_score?: number;
    /** The role this article may play as evidence. Decides selection order
     *  under budget pressure and which excerpt ceiling applies. */
    evidence_tier?: 'local' | 'relevant' | 'out_of_area' | 'recency';
    /** For a request about several listed subjects: this article's rank
     *  within the subject it was retrieved for, 0 for each subject's best.
     *  Absent on every other request. */
    reference_subject_rank?: number;
  }>;
  entity_registry_matches?: Array<{
    id: string;
    name: string;
    type: string;
    slug: string;
    aliases: string[];
    description: string | null;
  }>;
  entity_confidence_signals?: Array<{
    entity_name: string;
    exact_entity_registry_match: boolean;
    recent_direct_article_match: boolean;
    historical_direct_article_match: boolean;
    structured_entity_mentions_match: boolean;
  }>;
  relevant_historical_articles?: Array<{
    /** Stable identity for cross-section de-duplication. Never rendered. */
    id?: string | null;
    title: string;
    source: string;
    source_type: string;
    platform?: string | null;
    published_at: string | null;
    created_at?: string | null;
    category?: string | null;
    url?: string | null;
    entity_names: string[];
    entity_mentions: string[];
    match_reason: string;
    /** Bounded excerpt of already-stored text; see top_articles.excerpt.
     *  Historical articles are a recency fallback, never question-matched, so
     *  they are always cut at the ordinary ceiling. */
    excerpt?: string | null;
    excerpt_truncated?: boolean;
    excerpt_source_chars?: number;
  }>;
  recent_narratives?: Array<{
    entity_name: string;
    shift_type: string;
    /** For a volume spike this is a RATIO of article counts, not a count. */
    magnitude: number;
    /** Carries "(current vs previous articles)" — ARTICLE counts, which are a
     *  different quantity from source_count below. */
    narrative_tag: string | null;
    /** Distinct PUBLICATIONS among the current articles, not articles. */
    source_count: number;
    detected_at: string;
    /** Whether the shift's own SAMPLED source articles report from a province
     *  the question named. 'partial' when only some sampled sources could be
     *  established as local — because the rest are elsewhere, or because they
     *  could not be read; an unread source is not a confirmed non-local one.
     *  'not_established' means locality could not be shown, not that none
     *  exists. 'not_scoped' when the question named no province. The sample
     *  never establishes the scope of the whole underlying metric. */
    local_applicability?: 'local' | 'partial' | 'not_established' | 'not_scoped';
  }>;
  proxy_risk_candidates?: Array<{
    entity_name: string;
    signal_type: string;
    timestamp: string;
    evidence: string;
    reason: string;
    confidence: 'HIGH' | 'MEDIUM' | 'LOW';
    /** As for narratives: established from the signal's own evidence, never
     *  from the entity's identity, and only ever for the sampled sources. */
    local_applicability?: 'local' | 'partial' | 'not_established' | 'not_scoped';
    /** True when the candidate comes from a machine annotation — a classifier's
     *  entity sentiment, a risk category, a detected narrative shift — rather
     *  than from a configured alert threshold. A derived candidate cites an
     *  article for provenance; it is not a statement that article made. */
    derived_signal?: boolean;
  }>;
  older_context?: string[];
  pipeline_stats: {
    total_articles: number;
    articles_last_24h: number;
    active_feeds: number;
  };
  article_context_label?: string;
  context_window_date: string;
  user_query?: string | null;
  is_document_grounded_query?: boolean;
  request_scope?: AgentRequestScope;
  document_presence?: { status: 'complete' | 'unavailable'; matching_titles: string[] };
  manifesto_source_titles?: string[];
  has_knowledge_base_evidence?: boolean;
  knowledge_chunks?: Array<{
    document_name: string;
    chunk_text: string;
    chunk_id?: string;
    chunk_index?: number;
    source_type?: string;
    section?: string;
    /** Two query subject terms co-occur in the delivered excerpt. A bounded
     * retention signal, not evidence sufficiency or source authority. */
    question_relevant?: boolean;
  }>;
  pmg_records?: Array<{
    document_name: string;
    chunk_text: string;
    content_type: string;
    committee_name: string | null;
    published_at: string | null;
    source_url: string | null;
    source_attribution: string;
  }>;
}
