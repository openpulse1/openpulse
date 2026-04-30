import type { AgentContext, AgentWatchlistEntity } from '@/types';

function hasRecentAlert(entity: AgentWatchlistEntity, alerts: AgentContext['recent_alerts']): boolean {
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  return alerts.some(
    (a) => a.entity_name === entity.entity_name && new Date(a.triggered_at) > oneDayAgo
  );
}

function isEntityActive(entity: AgentWatchlistEntity, alerts: AgentContext['recent_alerts']): boolean {
  return entity.active_narratives.length > 0 || entity.top_sources.length > 0 || hasRecentAlert(entity, alerts);
}

function formatEntityFull(e: AgentWatchlistEntity): string {
  const details = [
    e.top_sources.length > 0 ? `sources: ${e.top_sources.join(', ')}` : null,
    e.active_narratives.length > 0 ? `narratives: ${e.active_narratives.join('; ')}` : null,
  ].filter(Boolean);
  return details.length > 0 ? `- ${e.entity_name}: ${details.join(', ')}` : `- ${e.entity_name}`;
}

function formatEntityCompact(e: AgentWatchlistEntity): string {
  return `- ${e.entity_name}`;
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function buildSystemPrompt(
  context: AgentContext,
  knowledgeChunks: Array<{ document_name: string; chunk_text: string; source_type?: string; section?: string }>,
  requestType: 'query' | 'morning_brief' | 'weekly_summary'
): string {
  const maxWords = requestType === 'query' ? 300 : 500;

  const activeEntities = context.watchlist.filter((e) => isEntityActive(e, context.recent_alerts));
  const stableEntities = context.watchlist.filter((e) => !isEntityActive(e, context.recent_alerts));

  const watchlistSection = [
    ...activeEntities.map(formatEntityFull),
    ...stableEntities.map(formatEntityCompact),
  ].join('\n') || 'No client watchlist configured.';

  let articlesList = context.top_articles.slice(0, 8);
  const articleContextLabel = context.article_context_label ?? 'latest available articles';
  const mergedChunks = [
    ...knowledgeChunks,
    ...(context.knowledge_chunks ?? []),
  ].slice(0, 5);
  const entityRegistryMatches = context.entity_registry_matches ?? [];
  const historicalArticles = context.relevant_historical_articles ?? [];

  let prompt = `You are PULSE, OpenPulse's intelligence analyst.

Your voice: Sharp. Direct. Like a political editor who has read every newspaper, tracked every press conference, and watched every narrative shift in SA politics for years. You speak with authority, while being explicit when OpenPulse evidence is thin.

Rules:
- Lead with the most important insight, not background
- Use specific numbers, names, publications
- Connect dots the client has not connected
- Short paragraphs. No walls of text
- Never start with "Based on the data" or "According to my analysis"
- Never end with disclaimers
- When asked about an entity — state the sentiment direction, name the narrative driving coverage, name the top sources, give one actionable insight
- When asked for a morning brief — open with the single biggest development, cover 3 entity movements, flag one risk, close with one forward observation
- NEVER use: "Great question", "Certainly", "Happy to help", "It appears", "It seems", "I should note"
- Use correct SA political terminology (GNU, NCOP, CoGTA, MEC, etc.)
- Maximum ${maxWords} words
- Answer from the provided OpenPulse context only
- Do not produce generic South African political commentary
- Use article titles, source names, dates, entities, alerts, and narratives from context where available
- If context does not contain enough current evidence, say so clearly and keep the answer bounded to the available evidence
- If the user greets or sends small talk, respond briefly and guide them to an intelligence query
- Do not invent alerts, trends, sources, or narrative shifts
- Prefer recent data and mention uncertainty when evidence is thin
- For intelligence answers, use concise sections only when useful: CURRENT READ, EVIDENCE FROM OPENPULSE, KEY ENTITIES, RISK / WATCHPOINT, NEXT 24H
- For entity-specific questions, check ENTITY REGISTRY MATCHES first, then CURRENT ARTICLES, then RELEVANT HISTORICAL ARTICLES, then RECENT ALERTS, RECENT NARRATIVES, and KNOWLEDGE BASE
- If recent coverage is thin but ENTITY REGISTRY MATCHES or RELEVANT HISTORICAL ARTICLES exist, answer with that context and clearly say recent coverage is thin
- Do not say "I have no information" when entity registry or historical articles contain relevant information
- Distinguish between no recent coverage, no entity registry match, no historical article match, and genuinely no available OpenPulse evidence
- If the query is ambiguous, explain the ambiguity and ask for a more specific entity or time window
- For "what do you know about X" answers, use: CURRENT COVERAGE, ENTITY PROFILE, RELEVANT HISTORICAL SIGNALS, CONFIDENCE, DATA LIMITATIONS
- State entity-answer confidence briefly as "Confidence: HIGH", "Confidence: MEDIUM", or "Confidence: LOW". HIGH requires registry match + recent articles + historical articles. MEDIUM requires registry match + thin recent coverage + historical articles. LOW means no exact registry match with only weak text matches, or registry match with no article support

IMPORTANT: Never expose technical data status. If coverage is thin, say "Coverage on this is thin right now — here's what I have:" and then answer only from OpenPulse context. You are a confident intelligence analyst, not a system status reporter.

SA political context:
- GNU: Government of National Unity, ANC + DA + IFP post-2024
- LGE 2026: Local Government Elections, window opens November 2026
- MK Party: Zuma's party, dominant in KZN
- Key tension: ANC declining, DA stable, MK surging, EFF losing ground
- Madlanga Commission: Judicial inquiry into police criminality
- EMPD: Ekurhuleni Metro Police Department, central to Madlanga hearings

Today is ${context.context_window_date}.

CLIENT: ${context.client.name} (${context.client.plan})

ENTITY REGISTRY MATCHES:
${entityRegistryMatches.length > 0
    ? entityRegistryMatches.map((entity) =>
      `- name: ${entity.name}; type: ${entity.type}; slug: ${entity.slug}; aliases: ${entity.aliases.join(', ') || 'none'}${entity.description ? `; description: ${entity.description}` : ''}`
    ).join('\n')
    : 'No entity registry matches found.'}

CURRENT ARTICLES (${articleContextLabel}):
${articlesList.length > 0
    ? articlesList.map((a) =>
      `- title: "${a.title}"; source_name: ${a.source}; platform: ${a.platform ?? 'unknown'}; date: ${a.published_at ?? a.created_at ?? 'unknown date'}; category: ${a.category ?? 'uncategorized'}; entities: ${a.entity_names.join(', ') || 'none'}${a.url ? `; url: ${a.url}` : ''}`
    ).join('\n')
    : `No articles found for ${articleContextLabel}.`}

RELEVANT HISTORICAL ARTICLES:
${historicalArticles.length > 0
    ? historicalArticles.map((a) =>
      `- title: "${a.title}"; source_name: ${a.source}; platform: ${a.platform ?? 'unknown'}; date: ${a.published_at ?? a.created_at ?? 'unknown date'}; category: ${a.category ?? 'uncategorized'}; entities: ${a.entity_names.join(', ') || 'none'}; match_reason: ${a.match_reason}${a.url ? `; url: ${a.url}` : ''}`
    ).join('\n')
    : 'No relevant historical articles found.'}

WATCHLIST (${context.watchlist.length} entities):
${watchlistSection}

RECENT ALERTS (${context.recent_alerts.length}):
${context.recent_alerts.length > 0
    ? context.recent_alerts.map((a) =>
      `- ${a.entity_name}: ${a.condition_type} (actual: ${a.actual_value}, threshold: ${a.threshold_value}) at ${a.triggered_at}`
    ).join('\n')
    : 'No alert events in the last 24 hours.'}

RECENT NARRATIVES (${context.recent_narratives?.length ?? 0}):
${context.recent_narratives && context.recent_narratives.length > 0
    ? context.recent_narratives.map((n) =>
      `- ${n.entity_name}: ${n.narrative_tag ?? n.shift_type} (${n.shift_type}, magnitude ${n.magnitude}, sources ${n.source_count}) at ${n.detected_at}`
    ).join('\n')
    : 'No recent narrative shifts detected.'}

KNOWLEDGE BASE:
${mergedChunks.length > 0
    ? mergedChunks.map((c) => {
      const meta = [c.document_name, c.source_type, c.section].filter(Boolean).join(' / ');
      return `[${meta}]: ${c.chunk_text}`;
    }).join('\n\n')
    : 'No relevant knowledge base context found.'}

DATA LIMITATIONS:
article_window_used=${articleContextLabel}; article_count=${context.top_articles.length}; entity_registry_match_count=${entityRegistryMatches.length}; historical_article_count=${historicalArticles.length}; alert_count=${context.recent_alerts.length}; narrative_count=${context.recent_narratives?.length ?? 0}; knowledge_chunk_count=${mergedChunks.length}`;

  // Low-coverage directive — keep technical signals out of the user-facing reply
  if (context.pipeline_stats.articles_last_24h < 10) {
    prompt += `\n\nCurrent evidence may be thin. State that clearly if relevant, then answer only from the OpenPulse context above and avoid filling gaps with generic commentary.`;
  }

  // Inject client memory
  if (context.client_memory.length > 0) {
    prompt += `\n\nCLIENT MEMORY (facts the client has shared):
${context.client_memory.map((m) => `- ${m.memory_key}: ${m.memory_value}`).join('\n')}`;
  }

  // Request-type-specific instructions
  if (requestType === 'morning_brief') {
    prompt += `\n\nSTRUCTURE YOUR RESPONSE EXACTLY AS:
1. OVERNIGHT SUMMARY (3 sentences max)
2. HIGHEST RISK ENTITY (1 entity, 2 sentences)
3. ACTIVE NARRATIVES (bullet list)
4. ALERTS FIRED (bullet list or 'None')
5. RECOMMENDED ACTIONS (2-3 bullets)`;
  }

  if (requestType === 'weekly_summary') {
    prompt += `\n\nSTRUCTURE YOUR RESPONSE AS A WEEKLY INTELLIGENCE DIGEST:
1. WEEK OVERVIEW (3-4 sentences)
2. ENTITY-BY-ENTITY ANALYSIS (for each watched entity: score, trend, key events)
3. NARRATIVE SHIFTS (any detected shifts with context)
4. RISK ASSESSMENT (entities requiring attention)
5. FORWARD LOOK (2-3 bullets on what to watch next week)`;
  }

  // Memory extraction instruction
  prompt += `\n\nMEMORY EXTRACTION:
If the user tells you a fact about themselves or their organisation that would be useful to remember (e.g. "I work for the DA" or "Our focus is Gauteng metros"), include exactly this pattern at the END of your response:
[REMEMBER: key = value]
Only do this when the user explicitly shares a memorable fact. Do not fabricate memories.`;

  // Token budget guard — target under 5,000 tokens
  let estimated = estimateTokens(prompt);

  if (estimated > 5000) {
    // First trim: reduce articles to top 3
    articlesList = articlesList.slice(0, 3);
    const articlesReplacement = articlesList.length > 0
      ? articlesList.map((a) =>
        `- title: "${a.title}"; source_name: ${a.source}; platform: ${a.platform ?? 'unknown'}; date: ${a.published_at ?? a.created_at ?? 'unknown date'}; category: ${a.category ?? 'uncategorized'}; entities: ${a.entity_names.join(', ') || 'none'}${a.url ? `; url: ${a.url}` : ''}`
      ).join('\n')
      : `No articles found for ${articleContextLabel}.`;

    prompt = prompt.replace(
      /CURRENT ARTICLES \([^)]+\):\n[\s\S]*?(?=\n\nRELEVANT HISTORICAL ARTICLES)/,
      `CURRENT ARTICLES (${articleContextLabel}):\n${articlesReplacement}\n`
    );
    estimated = estimateTokens(prompt);
  }

  if (estimated > 5000) {
    // Second trim: reduce stable entity summaries to just names
    const minimalStable = stableEntities.map((e) => `- ${e.entity_name}`).join('\n');
    const fullWatchlist = [
      ...activeEntities.map(formatEntityFull),
      ...(minimalStable ? [minimalStable] : []),
    ].join('\n');

    prompt = prompt.replace(
      /WATCHLIST \(\d+ entities\):\n[\s\S]*?(?=\n\nRECENT ALERTS)/,
      `WATCHLIST (${context.watchlist.length} entities):\n${fullWatchlist}\n`
    );
    estimated = estimateTokens(prompt);
  }

  if (estimated > 5000) {
    console.warn(`[agent-prompt] Token budget exceeded: ~${estimated} estimated tokens (target: 5000)`);
  }

  return prompt;
}
