import React from 'react';
import {
  Document,
  Page,
  View,
  Text,
  StyleSheet,
  renderToBuffer,
} from '@react-pdf/renderer';
import { getISOWeek } from 'date-fns';
import { callDeepSeek } from '@/lib/ai/deepseek';
import { createServiceClient } from '@/lib/supabase/server';
import { getWeightedSentiment, getSentimentTrajectory } from '@/lib/ai/sentiment';
import { getEntityRelationships } from '@/lib/ai/cooccurrence';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getBriefStorageBackend } from '@/lib/storage/brief';
import type {
  Client,
  Entity,
  NarrativeShift,
  AlertEvent,
  Article,
  EntityBriefData,
  BriefContent,
  BriefFile,
} from '@/types';

// ============================================================
// Colors
// ============================================================

const COLORS = {
  navy: '#0A1628',
  accent: '#0EA5E9',
  green: '#10B981',
  red: '#EF4444',
  gray: '#6B7280',
  lightBg: '#F8FAFC',
  border: '#E2E8F0',
  white: '#FFFFFF',
};

// ============================================================
// Styles
// ============================================================

const styles = StyleSheet.create({
  page: {
    paddingTop: 40,
    paddingBottom: 40,
    paddingLeft: 40,
    paddingRight: 40,
    fontFamily: 'Helvetica',
    fontSize: 10,
    color: COLORS.navy,
  },
  // Cover
  coverHeader: {
    backgroundColor: COLORS.navy,
    height: 120,
    marginLeft: -40,
    marginRight: -40,
    marginTop: -40,
    paddingLeft: 40,
    paddingRight: 40,
    justifyContent: 'center',
  },
  coverTitle: {
    color: COLORS.white,
    fontSize: 28,
    fontFamily: 'Helvetica-Bold',
    letterSpacing: 4,
  },
  coverSubtitle: {
    color: COLORS.accent,
    fontSize: 14,
    marginTop: 4,
  },
  coverClient: {
    color: COLORS.white,
    fontSize: 16,
    marginTop: 8,
  },
  coverDate: {
    color: COLORS.border,
    fontSize: 11,
    marginTop: 4,
  },
  confidentialBadge: {
    backgroundColor: COLORS.red,
    color: COLORS.white,
    fontSize: 9,
    fontFamily: 'Helvetica-Bold',
    paddingVertical: 2,
    paddingHorizontal: 8,
    alignSelf: 'flex-start',
    marginTop: 8,
    borderRadius: 2,
  },
  summaryBox: {
    backgroundColor: COLORS.lightBg,
    borderColor: COLORS.border,
    borderWidth: 1,
    padding: 16,
    marginTop: 24,
    borderRadius: 4,
  },
  summaryTitle: {
    fontSize: 12,
    fontFamily: 'Helvetica-Bold',
    marginBottom: 8,
    color: COLORS.navy,
  },
  summaryText: {
    fontSize: 10,
    lineHeight: 1.5,
    color: COLORS.gray,
  },
  footer: {
    position: 'absolute',
    bottom: 20,
    left: 40,
    right: 40,
    flexDirection: 'row',
    justifyContent: 'space-between',
    fontSize: 8,
    color: COLORS.gray,
  },
  // Entity section
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 12,
    marginTop: 8,
  },
  sectionBorder: {
    width: 4,
    height: 24,
    backgroundColor: COLORS.navy,
    marginRight: 10,
  },
  sectionTitle: {
    fontSize: 16,
    fontFamily: 'Helvetica-Bold',
    color: COLORS.navy,
  },
  sentimentRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 12,
  },
  sentimentScore: {
    fontSize: 28,
    fontFamily: 'Helvetica-Bold',
    marginRight: 12,
  },
  sentimentLabel: {
    fontSize: 10,
    color: COLORS.gray,
  },
  trendRow: {
    flexDirection: 'row',
    gap: 4,
    marginBottom: 12,
  },
  trendSquare: {
    width: 20,
    height: 20,
    borderRadius: 2,
  },
  pillContainer: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 4,
    marginBottom: 12,
  },
  pill: {
    backgroundColor: COLORS.lightBg,
    borderColor: COLORS.border,
    borderWidth: 1,
    paddingVertical: 2,
    paddingHorizontal: 8,
    borderRadius: 10,
    fontSize: 9,
    color: COLORS.navy,
  },
  // Table
  tableHeader: {
    flexDirection: 'row',
    backgroundColor: COLORS.navy,
    paddingVertical: 4,
    paddingHorizontal: 6,
  },
  tableHeaderText: {
    color: COLORS.white,
    fontSize: 8,
    fontFamily: 'Helvetica-Bold',
  },
  tableRow: {
    flexDirection: 'row',
    paddingVertical: 3,
    paddingHorizontal: 6,
    borderBottomColor: COLORS.border,
    borderBottomWidth: 1,
  },
  tableCell: {
    fontSize: 8,
    color: COLORS.navy,
  },
  // Articles
  articleItem: {
    marginBottom: 6,
    paddingBottom: 4,
    borderBottomColor: COLORS.border,
    borderBottomWidth: 1,
  },
  articleTitle: {
    fontSize: 9,
    fontFamily: 'Helvetica-Bold',
    color: COLORS.navy,
  },
  articleMeta: {
    fontSize: 8,
    color: COLORS.gray,
    marginTop: 1,
  },
  // Methodology
  methodologyTitle: {
    fontSize: 14,
    fontFamily: 'Helvetica-Bold',
    color: COLORS.navy,
    marginBottom: 12,
  },
  methodologyText: {
    fontSize: 9,
    lineHeight: 1.6,
    color: COLORS.gray,
  },
  label: {
    fontSize: 10,
    fontFamily: 'Helvetica-Bold',
    color: COLORS.navy,
    marginBottom: 4,
    marginTop: 8,
  },
});

// ============================================================
// Helpers
// ============================================================

function sentimentColor(score: number): string {
  if (score <= -0.5) return '#991B1B';
  if (score <= -0.2) return COLORS.red;
  if (score < 0.2) return COLORS.gray;
  if (score < 0.5) return COLORS.green;
  return '#065F46';
}

function trendColor(score: number): string {
  if (score <= -0.6) return '#991B1B';
  if (score <= -0.2) return '#F87171';
  if (score < 0.2) return '#D1D5DB';
  if (score < 0.6) return '#6EE7B7';
  return '#065F46';
}

function formatDate(d: Date): string {
  return d.toISOString().split('T')[0];
}

function getWeekLabel(date: Date): string {
  const week = getISOWeek(date);
  return `${date.getFullYear()}-W${String(week).padStart(2, '0')}`;
}

const METHODOLOGY_TEXT = `Data Sources
OpenPulse aggregates content from South African news RSS feeds, Bluesky social media, and YouTube channels. Each source is assigned a credibility tier (1-5) that weights its contribution to sentiment scores.

Scoring Methodology
Sentiment scores range from -1.0 (maximally negative) to +1.0 (maximally positive). Weighted scores account for source credibility, recency, and sample volume. Daily scores are aggregated from individual article-level entity mentions using a JSONB entity_mentions model that allows per-entity sentiment within multi-entity articles.

Entity Model
OpenPulse uses an entity-agnostic schema. Political parties, companies, persons, and industries are all tracked as entities with the same analytical framework. Co-occurrence detection identifies when entities appear together and classifies their relationship.

Narrative Shift Detection
Shifts are detected when current sentiment deviates from the 7-day rolling baseline by more than 1.5 standard deviations. Shifts are classified as spikes, sustained trends, or reversals.

Alert System
Alerts trigger when configurable conditions are met: sentiment thresholds, volume spikes/drops, narrative shifts, new co-occurrences, or source credibility changes. Each alert respects a cooldown period to prevent notification fatigue.

Disclaimer
This report is generated automatically. Sentiment analysis is probabilistic and may not capture nuance, sarcasm, or context-dependent meaning. Confidence scores are always provided alongside sentiment values. This brief is confidential and intended only for the named client.`;

// ============================================================
// PDF Components
// ============================================================

function CoverPage({ content }: { content: BriefContent }) {
  return (
    <Page size="A4" style={styles.page}>
      <View style={styles.coverHeader}>
        <Text style={styles.coverTitle}>OPENPULSE</Text>
        <Text style={styles.coverSubtitle}>INTELLIGENCE BRIEF</Text>
        <Text style={styles.coverClient}>{content.client.name}</Text>
        <Text style={styles.coverDate}>
          Week ending {formatDate(content.weekEndingDate)}
        </Text>
        <Text style={styles.confidentialBadge}>CONFIDENTIAL</Text>
      </View>
      <View style={styles.summaryBox}>
        <Text style={styles.summaryTitle}>Executive Summary</Text>
        <Text style={styles.summaryText}>{content.executiveSummary}</Text>
      </View>
      <View style={styles.footer}>
        <Text>Prepared {formatDate(new Date())}</Text>
        <Text>OpenPulse Intelligence Brief - CONFIDENTIAL</Text>
      </View>
    </Page>
  );
}

function EntitySectionPage({ data }: { data: EntityBriefData }) {
  const scoreDisplay = (data.sentiment.weighted_score * 5).toFixed(1);

  return (
    <Page size="A4" style={styles.page}>
      {/* Section header with navy left border */}
      <View style={styles.sectionHeader}>
        <View style={styles.sectionBorder} />
        <Text style={styles.sectionTitle}>{data.entity.name}</Text>
      </View>

      {/* Sentiment score */}
      <View style={styles.sentimentRow}>
        <Text
          style={[
            styles.sentimentScore,
            { color: sentimentColor(data.sentiment.weighted_score) },
          ]}
        >
          {scoreDisplay}
        </Text>
        <View>
          <Text style={styles.sentimentLabel}>7-day weighted</Text>
          <Text style={styles.sentimentLabel}>
            ({data.sentiment.sample_count} samples)
          </Text>
        </View>
      </View>

      {/* 7-day trend squares */}
      <Text style={styles.label}>7-Day Trend</Text>
      <View style={styles.trendRow}>
        {data.trajectory.raw_scores.slice(-7).map((score, i) => (
          <View
            key={i}
            style={[styles.trendSquare, { backgroundColor: trendColor(score) }]}
          />
        ))}
        {data.trajectory.raw_scores.length === 0 && (
          <Text style={{ fontSize: 9, color: COLORS.gray }}>No data available</Text>
        )}
      </View>

      {/* Active narratives */}
      {data.narrativeShifts.length > 0 && (
        <View>
          <Text style={styles.label}>Active Narratives</Text>
          <View style={styles.pillContainer}>
            {data.narrativeShifts.map((shift) => (
              <Text key={shift.id} style={styles.pill}>
                {shift.narrative_tag ?? shift.shift_type}
              </Text>
            ))}
          </View>
        </View>
      )}

      {/* Top co-occurrences */}
      {data.topCooccurrences.length > 0 && (
        <View>
          <Text style={styles.label}>Top Co-occurrences</Text>
          <View style={styles.tableHeader}>
            <Text style={[styles.tableHeaderText, { width: '40%' }]}>Entity</Text>
            <Text style={[styles.tableHeaderText, { width: '30%' }]}>Relationship</Text>
            <Text style={[styles.tableHeaderText, { width: '30%' }]}>Sentiment</Text>
          </View>
          {data.topCooccurrences.slice(0, 5).map((co) => (
            <View key={co.entity_id} style={styles.tableRow}>
              <Text style={[styles.tableCell, { width: '40%' }]}>
                {co.entity_name}
              </Text>
              <Text style={[styles.tableCell, { width: '30%' }]}>
                {co.dominant_relationship_type}
              </Text>
              <Text
                style={[
                  styles.tableCell,
                  { width: '30%', color: sentimentColor(co.avg_relationship_sentiment) },
                ]}
              >
                {co.avg_relationship_sentiment.toFixed(2)}
              </Text>
            </View>
          ))}
        </View>
      )}

      {/* Top articles */}
      {data.topArticles.length > 0 && (
        <View>
          <Text style={styles.label}>Key Articles</Text>
          {data.topArticles.slice(0, 5).map((article) => {
            const mention = article.entity_mentions?.find(
              (m) => m.entity_id === data.entity.id
            );
            return (
              <View key={article.id} style={styles.articleItem}>
                <Text style={styles.articleTitle}>{article.title}</Text>
                <Text style={styles.articleMeta}>
                  {article.source_name ?? 'Unknown'} | {article.published_at?.split('T')[0] ?? ''} | Score:{' '}
                  {mention ? mention.sentiment_score.toFixed(2) : 'N/A'}
                </Text>
              </View>
            );
          })}
        </View>
      )}

      {/* Alert events */}
      {data.alertEvents.length > 0 && (
        <View>
          <Text style={styles.label}>Alerts Triggered</Text>
          {data.alertEvents.map((ev) => (
            <View key={ev.id} style={styles.tableRow}>
              <Text style={[styles.tableCell, { width: '30%' }]}>
                {ev.condition_type}
              </Text>
              <Text style={[styles.tableCell, { width: '30%' }]}>
                {ev.triggered_at?.split('T')[0] ?? ''}
              </Text>
              <Text style={[styles.tableCell, { width: '20%' }]}>
                {ev.actual_value.toFixed(2)}
              </Text>
              <Text style={[styles.tableCell, { width: '20%' }]}>
                {ev.delivery_status}
              </Text>
            </View>
          ))}
        </View>
      )}

      <View style={styles.footer}>
        <Text>{data.entity.name}</Text>
        <Text>OpenPulse Intelligence Brief - CONFIDENTIAL</Text>
      </View>
    </Page>
  );
}

function AlertsSummaryPage({ alerts, entities }: { alerts: AlertEvent[]; entities: Map<string, string> }) {
  return (
    <Page size="A4" style={styles.page}>
      <View style={styles.sectionHeader}>
        <View style={styles.sectionBorder} />
        <Text style={styles.sectionTitle}>Alerts Summary</Text>
      </View>

      {alerts.length === 0 ? (
        <Text style={{ fontSize: 10, color: COLORS.gray, marginTop: 8 }}>
          No alerts triggered this week.
        </Text>
      ) : (
        <View>
          <View style={styles.tableHeader}>
            <Text style={[styles.tableHeaderText, { width: '25%' }]}>Entity</Text>
            <Text style={[styles.tableHeaderText, { width: '20%' }]}>Alert Type</Text>
            <Text style={[styles.tableHeaderText, { width: '20%' }]}>Triggered At</Text>
            <Text style={[styles.tableHeaderText, { width: '15%' }]}>Value</Text>
            <Text style={[styles.tableHeaderText, { width: '20%' }]}>Status</Text>
          </View>
          {alerts.map((ev) => (
            <View key={ev.id} style={styles.tableRow}>
              <Text style={[styles.tableCell, { width: '25%' }]}>
                {entities.get(ev.entity_id) ?? ev.entity_id.slice(0, 8)}
              </Text>
              <Text style={[styles.tableCell, { width: '20%' }]}>
                {ev.condition_type}
              </Text>
              <Text style={[styles.tableCell, { width: '20%' }]}>
                {ev.triggered_at?.split('T')[0] ?? ''}
              </Text>
              <Text style={[styles.tableCell, { width: '15%' }]}>
                {ev.actual_value.toFixed(2)}
              </Text>
              <Text style={[styles.tableCell, { width: '20%' }]}>
                {ev.delivery_status}
              </Text>
            </View>
          ))}
        </View>
      )}

      <View style={styles.footer}>
        <Text>Alerts Summary</Text>
        <Text>OpenPulse Intelligence Brief - CONFIDENTIAL</Text>
      </View>
    </Page>
  );
}

function MethodologyPage() {
  return (
    <Page size="A4" style={styles.page}>
      <Text style={styles.methodologyTitle}>Methodology &amp; Disclaimer</Text>
      <Text style={styles.methodologyText}>{METHODOLOGY_TEXT}</Text>
      <View style={styles.footer}>
        <Text>Methodology</Text>
        <Text>OpenPulse Intelligence Brief - CONFIDENTIAL</Text>
      </View>
    </Page>
  );
}

function BriefDocument({ content }: { content: BriefContent }) {
  const entityNameMap = new Map<string, string>();
  for (const section of content.entitySections) {
    entityNameMap.set(section.entity.id, section.entity.name);
  }

  return (
    <Document
      title={`OpenPulse Brief - ${content.client.name} - ${getWeekLabel(content.weekEndingDate)}`}
      author="OpenPulse"
    >
      <CoverPage content={content} />
      {content.entitySections.map((ed) => (
        <EntitySectionPage key={ed.entity.id} data={ed} />
      ))}
      <AlertsSummaryPage alerts={content.alertSummary} entities={entityNameMap} />
      <MethodologyPage />
    </Document>
  );
}

// ============================================================
// Function 1: generateClientBrief
// ============================================================

export async function generateClientBrief(
  clientId: string,
  weekEndingDate: Date,
  supabase?: SupabaseClient,
  deadline = Date.now() + 200_000
): Promise<Buffer> {
  const storageBackend = getBriefStorageBackend();
  const db = supabase ?? createServiceClient();
  assertBriefDeadline(deadline);

  const client = await loadBriefClient(db, clientId);

  // Use the same explicit watchlist as the rest of the client workspace.
  const { data: watchlist, error: watchlistError } = await db
    .from('client_watchlist')
    .select('entity_id')
    .eq('client_id', clientId);
  if (watchlistError) throw new Error('BRIEF_WATCHLIST_LOOKUP_FAILED');

  const entityIds = [...new Set((watchlist ?? []).map((row) => row.entity_id))];
  if (entityIds.length === 0) {
    throw new Error('Client has no active entity watchlist');
  }

  const { data: entities, error: entitiesError } = await db
    .from('entities')
    .select('*')
    .in('id', entityIds);
  if (entitiesError || !entities || entities.length !== entityIds.length) throw new Error('BRIEF_ENTITY_LOOKUP_FAILED');

  // Build data for each entity
  const entityData: EntityBriefData[] = [];
  const sevenDaysAgo = new Date(weekEndingDate.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();

  for (const entity of (entities ?? []) as Entity[]) {
    assertBriefDeadline(deadline);
    // Sentiment
    const sentiment = await getWeightedSentiment(entity.id, 7, db);
    const trajectory = await getSentimentTrajectory(entity.id, 7, db);

    // Active narrative shifts
    const { data: shifts, error: shiftsError } = await db
      .from('narrative_shifts')
      .select('*')
      .eq('entity_id', entity.id)
      .eq('is_active', true)
      .order('detected_at', { ascending: false });
    if (shiftsError) throw new Error('BRIEF_NARRATIVE_LOOKUP_FAILED');

    // Top 5 co-occurrences
    const topCooccurrences = await getEntityRelationships(entity.id, 7, 5, db);

    // Alert events from last 7 days
    const { data: clientAlerts, error: alertsError } = await db
      .from('alerts')
      .select('id')
      .eq('client_id', clientId)
      .eq('entity_id', entity.id);
    if (alertsError) throw new Error('BRIEF_ALERT_LOOKUP_FAILED');

    const alertIds = (clientAlerts ?? []).map((a) => a.id);
    let alertEvents: AlertEvent[] = [];
    if (alertIds.length > 0) {
      const { data: events, error: eventsError } = await db
        .from('alert_events')
        .select('*')
        .in('alert_id', alertIds)
        .gte('triggered_at', sevenDaysAgo)
        .order('triggered_at', { ascending: false });
      if (eventsError) throw new Error('BRIEF_ALERT_EVENT_LOOKUP_FAILED');
      alertEvents = (events ?? []) as AlertEvent[];
    }

    // Top 5 articles by sentiment extremity (most positive + most negative)
    const { data: recentArticles, error: articlesError } = await db
      .from('articles')
      .select('*')
      .gte('created_at', sevenDaysAgo)
      .eq('classifier_stage', 'llm')
      .neq('platform', 'bluesky')
      .filter('entity_mentions', 'cs', JSON.stringify([{ entity_id: entity.id }]))
      .order('created_at', { ascending: false })
      .limit(50);
    if (articlesError) throw new Error('BRIEF_ARTICLE_LOOKUP_FAILED');

    const articles = (recentArticles ?? []) as Article[];
    const scored = articles.map((a) => {
      const mention = a.entity_mentions?.find((m) => m.entity_id === entity.id);
      return { article: a, score: mention?.sentiment_score ?? 0 };
    });
    scored.sort((a, b) => Math.abs(b.score) - Math.abs(a.score));
    const topArticles = scored.slice(0, 5).map((s) => s.article);

    entityData.push({
      entity: entity as Entity,
      sentiment,
      trajectory,
      narrativeShifts: (shifts ?? []) as NarrativeShift[],
      topCooccurrences,
      alertEvents,
      topArticles,
    });
  }

  // Build content
  assertBriefDeadline(deadline);
  const content = await buildBriefContent(client as Client, entityData, weekEndingDate, deadline);

  // Render PDF
  assertBriefDeadline(deadline);
  const buffer = await renderPDF(content);
  assertBriefDeadline(deadline);

  // Upload the PDF.
  const weekLabel = getWeekLabel(weekEndingDate);
  const storagePath = `${clientId}/${weekLabel}.pdf`;

  await uploadBrief(db, storageBackend, storagePath, buffer, deadline);
  return buffer;
}

async function loadBriefClient(db: SupabaseClient, clientId: string): Promise<Client> {
  const { data: client, error: clientErr } = await db
    .from('clients')
    .select('*')
    .eq('id', clientId)
    .single();

  if (clientErr || !client) {
    throw new Error(`Client not found: ${clientId}`);
  }
  return client as Client;
}

async function uploadBrief(
  db: SupabaseClient,
  storageBackend: ReturnType<typeof getBriefStorageBackend>,
  storagePath: string,
  buffer: Buffer,
  deadline: number,
): Promise<void> {
  if (storageBackend === 'azure-blob') {
    const { uploadObject } = await import('@/lib/storage/blob');
    assertBriefDeadline(deadline);
    await uploadObject('briefs', storagePath, buffer, { contentType: 'application/pdf', overwrite: true });
    return;
  }

  // Ensure bucket exists
  const { data: buckets, error: bucketsError } = await db.storage.listBuckets();
  if (bucketsError) throw new Error('BRIEF_BUCKET_LOOKUP_FAILED');
  const bucketExists = (buckets ?? []).some((b) => b.name === 'briefs');
  if (!bucketExists) {
    const { error } = await db.storage.createBucket('briefs', { public: false });
    if (error) throw new Error('BRIEF_BUCKET_CREATE_FAILED');
  }

  assertBriefDeadline(deadline);
  const { error: uploadError } = await db.storage.from('briefs').upload(storagePath, buffer, {
    contentType: 'application/pdf',
    upsert: true,
  });
  if (uploadError) throw new Error('BRIEF_UPLOAD_FAILED');
}

// ============================================================
// Function 2: buildBriefContent
// ============================================================

export async function buildBriefContent(
  client: Client,
  entityData: EntityBriefData[],
  weekEndingDate: Date,
  deadline = Date.now() + 200_000
): Promise<BriefContent> {
  // Generate executive summary
  const executiveSummary = await generateExecutiveSummary(client, entityData, deadline);

  // Collect all alert events across entities
  const alertSummary = entityData.flatMap((ed) => ed.alertEvents);
  alertSummary.sort((a, b) =>
    (b.triggered_at ?? '').localeCompare(a.triggered_at ?? '')
  );

  // Collect all narrative shifts chronologically
  const narrativeTimeline = entityData.flatMap((ed) => ed.narrativeShifts);
  narrativeTimeline.sort((a, b) =>
    (a.detected_at ?? '').localeCompare(b.detected_at ?? '')
  );

  // Top 10 articles across all entities
  const allArticles = entityData.flatMap((ed) => ed.topArticles);
  const uniqueArticles = new Map<string, Article>();
  for (const a of allArticles) {
    if (!uniqueArticles.has(a.id)) {
      uniqueArticles.set(a.id, a);
    }
  }
  const topArticles = [...uniqueArticles.values()].slice(0, 10);

  return {
    client,
    weekEndingDate,
    executiveSummary,
    entitySections: entityData,
    alertSummary,
    narrativeTimeline,
    topArticles,
    methodology: METHODOLOGY_TEXT,
  };
}

// ============================================================
// Function 3: renderPDF
// ============================================================

export async function renderPDF(content: BriefContent): Promise<Buffer> {
  const buffer = await renderToBuffer(
    <BriefDocument content={content} />
  );
  return Buffer.from(buffer);
}

// ============================================================
// Function 4: getClientBriefs
// ============================================================

export async function getClientBriefs(
  clientId: string,
  supabase?: SupabaseClient
): Promise<BriefFile[]> {
  if (getBriefStorageBackend() === 'azure-blob') {
    const { listObjects, signedReadUrl } = await import('@/lib/storage/blob');
    const prefix = `${clientId}/`;
    const files = (await listObjects('briefs', prefix))
      .filter(file => file.name.startsWith(prefix) && file.name.endsWith('.pdf') && !file.name.slice(prefix.length).includes('/'))
      .sort((a, b) => b.name.localeCompare(a.name));
    return Promise.all(files.map(async file => ({
      filename: file.name.slice(prefix.length),
      path: file.name,
      signedUrl: await signedReadUrl('briefs', file.name, 3600),
      weekEnding: file.name.slice(prefix.length).replace('.pdf', ''),
      createdAt: file.createdAt?.toISOString() ?? '',
    })));
  }
  const db = supabase ?? createServiceClient();

  const { data: files, error } = await db.storage
    .from('briefs')
    .list(clientId, { sortBy: { column: 'name', order: 'desc' } });

  if (error || !files) return [];

  const briefs: BriefFile[] = [];
  for (const file of files) {
    if (!file.name.endsWith('.pdf')) continue;

    const path = `${clientId}/${file.name}`;
    const { data: signedData } = await db.storage
      .from('briefs')
      .createSignedUrl(path, 3600); // 1-hour expiry

    briefs.push({
      filename: file.name,
      path,
      signedUrl: signedData?.signedUrl ?? '',
      weekEnding: file.name.replace('.pdf', ''),
      createdAt: file.created_at ?? '',
    });
  }

  return briefs;
}

// ============================================================
// Executive Summary Generator
// ============================================================

async function generateExecutiveSummary(
  client: Client,
  entityData: EntityBriefData[],
  deadline: number
): Promise<string> {
  // The same bounded production provider serves the weekly summary.
  const apiKey = process.env.AZURE_OPENAI_API_KEY;
  if (apiKey) {
    try {
      const entitySummaries = entityData.map((ed) => ({
        name: ed.entity.name,
        score: ed.sentiment.weighted_score.toFixed(2),
        samples: ed.sentiment.sample_count,
        narratives: ed.narrativeShifts.map((s) => s.narrative_tag).filter(Boolean),
        alertCount: ed.alertEvents.length,
      }));
      const formattedEntitySummaries = entitySummaries.map((entity) => {
        const narratives = entity.narratives.length > 0
          ? `, narratives: ${entity.narratives.join(', ')}`
          : '';
        return `${entity.name} (score: ${entity.score}, ${entity.samples} samples, ${entity.alertCount} alerts${narratives})`;
      }).join('; ');

      const instructionText = `You are writing the executive summary for a weekly intelligence brief for a South African political/business client.

Client: ${client.name}
Entities monitored: ${formattedEntitySummaries}

Write a 3-4 sentence executive summary. Be factual, concise, and suitable for a senior decision-maker. Mention the most notable movements, any active narrative shifts, and the overall alert picture. Do not use bullet points. Do not add greetings or sign-offs.`;

      assertBriefDeadline(deadline);
      const response = await callDeepSeek('Write a factual weekly intelligence summary from the supplied observations.', instructionText, 'answer', deadline - Date.now());
      if (response.text) return response.text;
    } catch {
      // Fall through to template
    }
  }

  // Template fallback
  return generateTemplateSummary(entityData);
}

function assertBriefDeadline(deadline: number): void {
  if (Date.now() >= deadline) throw new Error('BRIEF_DEADLINE_EXPIRED');
}

export function generateTemplateSummary(entityData: EntityBriefData[]): string {
  if (entityData.length === 0) {
    return 'No entity data available for this reporting period.';
  }

  const sorted = [...entityData].sort(
    (a, b) => a.sentiment.weighted_score - b.sentiment.weighted_score
  );
  const worst = sorted[0];
  const best = sorted[sorted.length - 1];
  const totalAlerts = entityData.reduce((sum, ed) => sum + ed.alertEvents.length, 0);
  const totalShifts = entityData.reduce((sum, ed) => sum + ed.narrativeShifts.length, 0);

  let summary = `This week's intelligence brief covers ${entityData.length} monitored ${entityData.length === 1 ? 'entity' : 'entities'}.`;

  if (worst.sentiment.weighted_score < -0.1) {
    summary += ` ${worst.entity.name} showed concerning sentiment at ${(worst.sentiment.weighted_score * 5).toFixed(1)}/5.`;
  }
  if (best.sentiment.weighted_score > 0.1 && best.entity.id !== worst.entity.id) {
    summary += ` ${best.entity.name} maintained stronger positioning at ${(best.sentiment.weighted_score * 5).toFixed(1)}/5.`;
  }
  if (totalAlerts > 0) {
    summary += ` ${totalAlerts} alert${totalAlerts === 1 ? ' was' : 's were'} triggered across all watched entities.`;
  }
  if (totalShifts > 0) {
    summary += ` ${totalShifts} narrative shift${totalShifts === 1 ? '' : 's'} detected.`;
  }
  if (totalAlerts === 0 && totalShifts === 0) {
    summary += ' No alerts or narrative shifts were detected this period.';
  }

  return summary;
}
