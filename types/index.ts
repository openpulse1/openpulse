// OpenPulse Type Definitions

// ============================================================
// Enums
// ============================================================

export type EntityType = 'political_party' | 'company' | 'person' | 'industry';

export type ContentSource = 'rss' | 'bluesky' | 'youtube' | 'reddit' | 'twitter' | 'tiktok';

export type ClassifierStage = 'unprocessed' | 'no_match' | 'keyword' | 'llm' | 'failed';

export type AlertType = 'sentiment_spike' | 'volume_spike' | 'narrative_shift' | 'threshold_breach';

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
  metadata: Record<string, unknown>;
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
  entity_mentions: EntityMention[];
  dominant_themes: string[];
  issue_categories: string[];
  classifier_stage: ClassifierStage;
  classifier_confidence: number | null;
  model_used: string | null;
  processing_error: string | null;
  retry_count: number;
  last_retry_at: string | null;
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
  computed_at: string;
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

// ============================================================
// Database Insert Types (omit auto-generated fields)
// ============================================================

export type EntityInsert = Omit<Entity, 'id' | 'created_at' | 'updated_at'>;
export type ArticleInsert = Omit<Article, 'id' | 'created_at' | 'updated_at'>;
export type SocialPostInsert = Omit<SocialPost, 'id' | 'created_at' | 'updated_at'>;
export type YoutubeVideoInsert = Omit<YoutubeVideo, 'id' | 'created_at' | 'updated_at'>;
export type AlertInsert = Omit<Alert, 'id' | 'created_at'>;
