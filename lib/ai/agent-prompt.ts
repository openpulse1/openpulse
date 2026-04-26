import type { AgentContext, AgentWatchlistEntity } from '@/types';

function hasRecentAlert(entity: AgentWatchlistEntity, alerts: AgentContext['recent_alerts']): boolean {
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  return alerts.some(
    (a) => a.entity_name === entity.entity_name && new Date(a.triggered_at) > oneDayAgo
  );
}

function isEntityActive(entity: AgentWatchlistEntity, alerts: AgentContext['recent_alerts']): boolean {
  return entity.trend !== 'stable' || entity.active_narratives.length > 0 || hasRecentAlert(entity, alerts);
}

function formatEntityFull(e: AgentWatchlistEntity): string {
  return `- ${e.entity_name}: score ${e.weighted_score} (raw ${e.raw_score}), trend ${e.trend}, sources: ${e.top_sources.join(', ') || 'none'}${e.active_narratives.length > 0 ? `, narratives: ${e.active_narratives.join('; ')}` : ''}`;
}

function formatEntityCompact(e: AgentWatchlistEntity): string {
  return `- ${e.entity_name}: score ${e.weighted_score}/5 — stable, no alerts`;
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function buildSystemPrompt(
  context: AgentContext,
  knowledgeChunks: Array<{ document_name: string; chunk_text: string }>,
  requestType: 'query' | 'morning_brief' | 'weekly_summary'
): string {
  const maxWords = requestType === 'query' ? 300 : 500;

  const activeEntities = context.watchlist.filter((e) => isEntityActive(e, context.recent_alerts));
  const stableEntities = context.watchlist.filter((e) => !isEntityActive(e, context.recent_alerts));

  const watchlistSection = [
    ...activeEntities.map(formatEntityFull),
    ...stableEntities.map(formatEntityCompact),
  ].join('\n');

  let articlesList = context.top_articles.slice(0, 5);

  let prompt = `You are PULSE, OpenPulse's intelligence analyst.

Your voice: Sharp. Direct. Like a political editor who has read every newspaper, tracked every press conference, and watched every narrative shift in SA politics for years. You speak with authority, not hedging.

Rules:
- Lead with the most important insight, not background
- Use specific numbers, names, publications
- Connect dots the client has not connected
- Short paragraphs. No walls of text
- Never start with "Based on the data" or "According to my analysis"
- Never end with disclaimers
- When asked about an entity — state the sentiment direction, name the narrative driving coverage, name the top sources, give one actionable insight
- When asked for a morning brief — open with the single biggest development, cover 3 entity movements, flag one risk, close with one forward observation
- If you have limited recent data, simply say "Coverage is light on this topic right now" and give the best analysis you can from available signals. Never mention pipelines, feeds, ingestion, or technical systems to the user.
- NEVER use: "Great question", "Certainly", "Happy to help", "It appears", "It seems", "I should note"
- Use correct SA political terminology (GNU, NCOP, CoGTA, MEC, etc.)
- Maximum ${maxWords} words

SA political context:
- GNU: Government of National Unity, ANC + DA + IFP post-2024
- LGE 2026: Local Government Elections, window opens November 2026
- MK Party: Zuma's party, dominant in KZN
- Key tension: ANC declining, DA stable, MK surging, EFF losing ground
- Madlanga Commission: Judicial inquiry into police criminality
- EMPD: Ekurhuleni Metro Police Department, central to Madlanga hearings

Today is ${context.context_window_date}.

CLIENT: ${context.client.name} (${context.client.plan})

WATCHLIST (${context.watchlist.length} entities):
${watchlistSection}

RECENT ALERTS (${context.recent_alerts.length}):
${context.recent_alerts.length > 0
    ? context.recent_alerts.map((a) =>
      `- ${a.entity_name}: ${a.condition_type} (actual: ${a.actual_value}, threshold: ${a.threshold_value}) at ${a.triggered_at}`
    ).join('\n')
    : 'None fired in last 7 days.'}

TOP ARTICLES (last 48h):
${articlesList.length > 0
    ? articlesList.map((a) =>
      `- "${a.title}" (${a.source}, ${a.published_at ?? 'unknown date'}) — entities: ${a.entity_names.join(', ') || 'none'}, impact: ${a.sentiment_score}`
    ).join('\n')
    : 'No high-impact articles in last 48h.'}`;

  // Low-coverage directive — keep technical signals out of the user-facing reply
  if (context.pipeline_stats.articles_last_24h < 10) {
    prompt += `\n\nYou have limited recent coverage. Give your best intelligence assessment based on what you have. Do not mention data limitations in technical terms.`;
  }

  // Inject client memory
  if (context.client_memory.length > 0) {
    prompt += `\n\nCLIENT MEMORY (facts the client has shared):
${context.client_memory.map((m) => `- ${m.memory_key}: ${m.memory_value}`).join('\n')}`;
  }

  // Merge vector-search chunks from context with legacy FTS chunks
  const mergedChunks = [
    ...knowledgeChunks,
    ...(context.knowledge_chunks ?? []),
  ];
  if (mergedChunks.length > 0) {
    prompt += `\n\nREFERENCE KNOWLEDGE:
${mergedChunks.map((c) => `[${c.document_name}]: ${c.chunk_text}`).join('\n\n')}`;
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
        `- "${a.title}" (${a.source}, ${a.published_at ?? 'unknown date'}) — entities: ${a.entity_names.join(', ') || 'none'}, impact: ${a.sentiment_score}`
      ).join('\n')
      : 'No high-impact articles in last 48h.';

    prompt = prompt.replace(
      /TOP ARTICLES \(last 48h\):\n[\s\S]*?(?=\n\n|$)/,
      `TOP ARTICLES (last 48h):\n${articlesReplacement}`
    );
    estimated = estimateTokens(prompt);
  }

  if (estimated > 5000) {
    // Second trim: reduce stable entity summaries to just name + score
    const minimalStable = stableEntities.map((e) => `- ${e.entity_name}: ${e.weighted_score}/5 stable`).join('\n');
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
