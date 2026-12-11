# PULSE Agent Memory Architecture

## Status

Roadmap architecture. Not all parts are built yet.

## Purpose

PULSE should not be a generic chatbot attached to a dashboard.

The long-term goal is to make PULSE behave like a political intelligence analyst: it should retrieve the right evidence, understand the current user context, compare against historical patterns, respect tenant boundaries, and answer from OpenPulse data rather than guesswork.

The memory system is central to that direction.

Memory must not be treated as one large store where everything is dumped. Different kinds of memory need different storage, retrieval, security, and performance rules.

## Core principle

Use the right memory layer for the right job.

```text
Use vector search for meaning.
Use SQL for facts, ownership, filters, dates, permissions, entities, and relationships.
```

A vector store is useful when the question is semantic, for example:

```text
Find the document chunks that are most similar to this question.
```

SQL is better when the system needs exactness, for example:

```text
Fetch ANC-related articles from the last 7 days for this authenticated client's watchlist.
```

The strongest version of PULSE will use both.

## Memory layers

PULSE should have five memory layers:

```text
1. Conversation memory
2. Knowledge memory
3. Live intelligence memory
4. Analytical memory
5. Client preference memory
```

Each layer has a different purpose.

## Full memory architecture

```mermaid
flowchart TD
    USER[User question] --> ROUTER[Question router]

    ROUTER --> TYPE{Question type}

    TYPE -->|Follow-up| CHAT[Conversation memory]
    TYPE -->|Document or legal question| KB[Knowledge memory]
    TYPE -->|Current events| LIVE[Live intelligence memory]
    TYPE -->|Trend or comparison| ANALYTIC[Analytical memory]
    TYPE -->|Personalized answer| PREF[Client preference memory]

    CHAT --> BUILDER[Context builder]
    KB --> BUILDER
    LIVE --> BUILDER
    ANALYTIC --> BUILDER
    PREF --> BUILDER

    BUILDER --> BUDGET[Context budgeting]
    BUDGET --> PROMPT[System prompt + selected context + user question]
    PROMPT --> MODEL[PULSE model]
    MODEL --> ANSWER[Answer]

    ANSWER --> LOG[Query log]
    ANSWER --> MEMCHECK{Worth saving?}
    MEMCHECK -->|Yes| SAVE[Save compact memory]
    MEMCHECK -->|No| END[End]
    SAVE --> ANALYTIC
    LOG --> CHAT
```

The question router is important. Without it, PULSE will fetch too much context on every request. That will make answers slower, more expensive, and less focused.

With routing, the agent retrieves only what matters.

## 1. Conversation memory

Conversation memory is short-term memory inside the current chat or session.

It exists so PULSE can understand follow-up questions.

Example:

```text
User: What changed around immigration this week?
PULSE: Gives answer.
User: Who is driving that?
```

The second question only makes sense if the agent remembers that “that” refers to the immigration narrative discussed in the previous turn.

### What conversation memory stores

```text
- Current user question
- Last few user messages
- Last few PULSE answers
- Entities already discussed
- Topics already discussed
- Time range already discussed
- Last answer summary
- Unresolved follow-up context
```

### Storage

Conversation memory should use relational storage first.

Candidate tables:

```text
agent_sessions
agent_query_log
```

The system should not send the entire chat history forever.

A better pattern:

```text
Last 5 to 10 turns: raw messages
Older turns: compact summary
```

### Diagram

```mermaid
flowchart LR
    U[User message] --> S[agent_sessions]
    S --> R[Recent raw turns]
    S --> SUM[Older session summary]
    R --> C[Context builder]
    SUM --> C
    C --> M[PULSE model]
```

### Design rule

Conversation memory should help with continuity, not become the main source of truth.

If a question needs evidence, PULSE must still retrieve from live intelligence, knowledge memory, or analytical memory.

## 2. Knowledge memory

Knowledge memory is the long-term reference layer.

It stores stable documents that do not change every hour.

Examples:

```text
- Constitution
- POPIA
- IEC regulations
- party manifestos
- Zondo Commission documents
- SONA speeches
- budget documents
- governance reports
- municipal reports
- public policy documents
```

This is the RAG layer.

### What knowledge memory does

Knowledge memory helps PULSE answer questions that require grounding in documents.

Examples:

```text
What does POPIA imply for storing user data?
What does the Constitution say about the IEC?
What did a party manifesto say about jobs?
What does an IEC document say about local government elections?
```

### Storage

Knowledge memory belongs in a vector-enabled table, with metadata that still allows SQL filtering.

Candidate table:

```text
knowledge_base
- id
- content
- embedding
- source
- source_type
- section
- chunk_index
- total_chunks
- metadata
```

### Ingestion flow

```mermaid
flowchart TD
    DOC[Document or PDF] --> PARSE[Parse text]
    PARSE --> CLEAN[Clean text]
    CLEAN --> CHUNK[Chunk text]
    CHUNK --> EMBED[Create embeddings]
    EMBED --> STORE[(knowledge_base vector store)]
```

### Retrieval flow

```mermaid
flowchart TD
    Q[User question] --> QE[Embed question]
    QE --> VS[Vector similarity search]
    Q --> KW[Keyword fallback search]
    VS --> TOP[Top relevant chunks]
    KW --> TOP
    TOP --> FILTER[Filter by source, type, and relevance]
    FILTER --> CTX[Inject selected chunks into context]
    CTX --> M[PULSE answer]
```

### Design rule

Knowledge memory should be cited internally by source name and section metadata.

PULSE should not answer document-grounded questions from general model knowledge when a document source is available.

If relevant documents are missing, PULSE should say the knowledge base does not yet contain enough material.

## 3. Live intelligence memory

Live intelligence memory is the current state of OpenPulse.

It is not long-term memory. It is the latest operational signal.

### What it includes

```text
- Latest articles
- YouTube videos
- Social posts
- Entity mentions
- Current sentiment scores
- Recent narrative shifts
- Recent alerts
- Watchlist activity
- Source-level movement
```

### Main use cases

```text
What happened today?
What changed this week?
Which party is under pressure?
What is driving this narrative?
What should I watch next?
```

### Architecture

```mermaid
flowchart TD
    RSS[RSS feeds] --> DB[(articles)]
    YT[YouTube] --> DB
    SOC[Social sources] --> DB

    DB --> CLASSIFY[Classification]
    CLASSIFY --> SENT[Sentiment]
    SENT --> ENT[Entity mentions]
    ENT --> SNAP[Entity snapshots]
    ENT --> NARR[Narrative shifts]
    SNAP --> LIVE[Live intelligence context]
    NARR --> LIVE
    LIVE --> BUILDER[Context builder]
    BUILDER --> PULSE[PULSE answer]
```

### Design rule

Live intelligence retrieval should be targeted.

PULSE should not always fetch the same fixed block of recent articles.

Examples:

```text
Current pulse question:
Fetch recent articles, active narratives, and current sentiment.

Entity question:
Fetch recent articles and snapshots for the requested entity.

YouTube question:
Fetch recent videos and linked entity signals.

Social question:
Fetch social-specific signals, not the full news feed.
```

## 4. Analytical memory

Analytical memory is the most important long-term upgrade.

This is where OpenPulse stores what it has learned from previous analysis.

It is different from raw articles. It is also different from stable documents.

Analytical memory stores interpreted historical signal.

### What analytical memory stores

```text
- Daily summaries
- Weekly summaries
- Entity movement summaries
- Narrative shift summaries
- Alert explanations
- Previous brief conclusions
- Recurring narrative patterns
- Known political event patterns
- Historical comparisons
- Risk notes
```

### Why it matters

Without analytical memory, PULSE can answer from the current feed but struggles to compare against past behaviour.

With analytical memory, PULSE can answer questions like:

```text
Has this happened before?
Is this spike unusual?
How does this compare to last month?
Is this a new narrative or a recurring one?
What usually follows this kind of movement?
```

### Example

```text
Current signal:
Immigration narrative spikes again.

Analytical memory:
Similar spikes happened during previous Operation Dudula coverage, border-control announcements, and local service-delivery disputes.

Better answer:
This is not an isolated spike. It resembles earlier immigration-linked narratives where local service delivery, party positioning, and public frustration overlapped.
```

### Storage

Analytical memory should start in SQL.

Candidate table:

```text
analytical_memory
- id
- memory_type
- entity_id
- topic
- summary
- confidence
- start_date
- end_date
- source_count
- created_at
- metadata
```

Later, analytical summaries can also be embedded for semantic retrieval.

### Architecture

```mermaid
flowchart TD
    LIVE[Live intelligence data] --> DAILY[Daily summary]
    LIVE --> WEEKLY[Weekly brief]
    LIVE --> SHIFT[Narrative shift detection]
    LIVE --> ALERT[Alert evaluation]

    DAILY --> AM[(analytical_memory)]
    WEEKLY --> AM
    SHIFT --> AM
    ALERT --> AM

    AM --> RET[Historical retriever]
    RET --> CTX[Context builder]
    CTX --> PULSE[PULSE answer]
```

### Design rule

Analytical memory should store compact conclusions, not entire raw feeds.

Raw data stays in source tables. Analytical memory stores the interpretation layer.

## 5. Client preference memory

Client preference memory personalizes PULSE to the authenticated user or tenant.

This layer must be tenant-safe.

### What it stores

```text
- Watchlist entities
- Preferred topics
- Preferred regions
- Saved queries
- Alert preferences
- Brief preferences
- Previous recurring interests
- Preferred answer depth
```

### Example

```text
Client A cares about ANC, DA, EFF, coalition risk, and Gauteng.
Client B cares about immigration, municipalities, service delivery, and KZN.

Same question:
What changed this week?

Different answer focus:
PULSE should prioritize the client's watchlist and preferences.
```

### Architecture

```mermaid
flowchart TD
    AUTH[Authenticated user] --> CLIENT[Resolve client server-side]
    CLIENT --> W[Watchlist]
    CLIENT --> PREF[Preferences]
    CLIENT --> HISTORY[Past queries]

    W --> CTX[Context builder]
    PREF --> CTX
    HISTORY --> CTX
    CTX --> PULSE[PULSE answer]
```

### Security rule

The browser must never choose the client.

The current client must be resolved server-side from the authenticated identity.

PULSE must never retrieve another tenant's preferences, sessions, summaries, watchlists, alerts, or documents.

## Question routing

The question router decides what memory layers are needed.

This can start as rule-based logic before becoming more advanced.

### Question type: current pulse

Examples:

```text
What happened today?
What changed this week?
What is the latest on the ANC?
```

Retrieve:

```text
- Recent articles
- Recent sentiment scores
- Narrative shifts
- Alerts
- Relevant videos/social posts
```

### Question type: entity analysis

Examples:

```text
Why is DA sentiment down?
What is driving pressure on Ramaphosa?
What changed around MK Party this week?
```

Retrieve:

```text
- Entity profile
- Recent articles for entity
- Entity snapshots
- Narrative shifts for entity
- Recent alerts
- Analytical memory for that entity
```

### Question type: document-grounded

Examples:

```text
What does POPIA say about this?
What does the Constitution say about the IEC?
What do the manifestos say about jobs?
```

Retrieve:

```text
- Knowledge-base chunks
- Keyword fallback results
- Source metadata
```

### Question type: historical comparison

Examples:

```text
Has this happened before?
How does this compare to last month?
Is this narrative recurring?
```

Retrieve:

```text
- Analytical memory
- Historical snapshots
- Previous summaries
- Past narrative shifts
```

### Question type: follow-up

Examples:

```text
Why?
Who benefits?
What about Gauteng?
What should I watch next?
```

Retrieve:

```text
- Conversation memory
- Last answer summary
- Targeted live or analytical context
```

## Context builder

The context builder is more important than the system prompt.

A strong system prompt with weak context still produces weak answers.

A strong context builder gives PULSE the right evidence before the model is called.

### Context builder responsibilities

```text
- Resolve authenticated client
- Classify question type
- Retrieve only needed memory layers
- Filter by tenant and permissions
- Filter by time range
- Filter by entity/topic/source
- Rank retrieved evidence
- Remove irrelevant context
- Fit evidence into a context budget
- Add source and date metadata
- Build the final model input
```

### Context budget rule

Do not send everything.

Recommended starting budgets:

```text
Quick answer:
- Last 3 to 5 conversation turns
- 5 to 10 relevant articles or summaries
- 3 to 5 document chunks if needed

Standard answer:
- Last 5 to 10 conversation turns
- 10 to 20 relevant articles or summaries
- 5 to 8 document chunks if needed
- selected analytical memory

Deep answer:
- Session summary
- 20+ selected signals
- document chunks
- historical summaries
- entity snapshots
- analytical memory
```

## System prompt discipline

The system prompt should define behaviour, not carry the whole memory.

The system prompt should tell PULSE how to behave with the context it receives.

### Required system prompt principles

```text
You are PULSE, the OpenPulse political intelligence analyst.

Answer from the provided context first.
Use live intelligence for current events.
Use knowledge memory for laws, documents, manifestos, and reports.
Use analytical memory for historical comparison and recurring patterns.
Use client preference memory for watchlist-aware prioritisation.
Use conversation memory for follow-up questions.

If context is weak, say what is missing.
If the answer is uncertain, state the uncertainty.
Do not invent sources, numbers, dates, entities, or events.
Prioritize South African political relevance.
Keep answers concise and analyst-style.
When useful, end with what the user should watch next.
```

The prompt should not become bloated. Intelligence should come from retrieval and memory design, not from a long instruction block.

## Speed and latency improvements

Making PULSE smarter must not make it slower.

Speed should be improved through retrieval design, caching, precomputation, and streaming.

### 1. Retrieve less context

Do not always fetch the same large article set.

Examples:

```text
Current pulse question:
Fetch 20 recent relevant signals.

Entity question:
Fetch 10 to 20 signals for that entity.

Document question:
Fetch 5 to 8 document chunks.

Follow-up:
Fetch last answer summary and targeted context.
```

Less irrelevant context usually means faster and better answers.

### 2. Parallelize retrieval

Avoid sequential retrieval when memory layers can be fetched at the same time.

Bad pattern:

```text
fetch articles
then fetch watchlist
then fetch narratives
then fetch knowledge chunks
then build context
```

Better pattern:

```text
Promise.all([
  fetchArticles(),
  fetchWatchlist(),
  fetchNarratives(),
  fetchEntitySnapshots(),
  fetchKnowledgeChunks()
])
```

### 3. Cache common context

Cache stable or frequently used context:

```text
- Watchlist
- Entity profiles
- Latest 24h summaries
- Daily narrative summaries
- Common document lookups
- Recent entity snapshots
```

### 4. Precompute summaries

The system should not send 50 raw articles to the model every time.

Precompute:

```text
- daily entity summaries
- daily narrative summaries
- weekly entity summaries
- topic summaries
- source summaries
- alert explanation summaries
```

Then PULSE retrieves summaries first and raw articles only when needed.

### 5. Stream answers

Streaming should remain part of the agent path so the answer begins loading quickly even when the full response takes longer.

### 6. Add answer modes

Different questions need different depth.

Potential modes:

```text
quick
standard
deep
```

Quick mode should return a short analyst answer.

Standard mode should provide the normal PULSE response.

Deep mode should use broader retrieval, historical comparison, document grounding, and risk/watchlist logic.

## Expected analyst question patterns

PULSE should eventually understand common analyst workflows.

This does not mean hardcoding answers. It means classifying common question patterns and preparing the right retrieval plan.

Expected question patterns:

```text
What changed today?
Why does this matter?
Which entity is under pressure?
What is driving this narrative?
Is this sentiment shift meaningful?
What are people reacting to?
Which source started this story?
How does this compare to last week?
Which province or municipality is affected?
What should I watch next?
What are the risks for this entity?
What is the political implication?
Has this happened before?
Who benefits from this narrative?
Which actors are being linked together?
```

These patterns can later support suggested questions and proactive intelligence.

## Memory write-back

Not every answer should be saved as long-term memory.

PULSE should save only useful analytical output.

### Worth saving

```text
- daily/weekly summaries
- entity movement explanations
- major narrative shift explanations
- alert explanations
- user-confirmed useful insights
- recurring client interests
- resolved investigation summaries
```

### Not worth saving

```text
- casual user questions
- repeated clarifications
- low-confidence answers
- unsupported speculation
- temporary UI questions
- failed retrieval outputs
```

### Write-back flow

```mermaid
flowchart TD
    ANSWER[PULSE answer] --> CHECK{Is this useful memory?}
    CHECK -->|No| DISCARD[Do not save long-term]
    CHECK -->|Yes| SUM[Create compact summary]
    SUM --> TAG[Tag entity, topic, date range, confidence]
    TAG --> STORE[(analytical_memory)]
    STORE --> FUTURE[Available for future retrieval]
```

## Security considerations

Agent memory is a product feature and a security boundary.

Bad memory design can create serious failures:

```text
- Cross-tenant memory leakage
- Retrieval of another client's summaries
- Incorrect personalization
- Overexposure of private documents
- Hallucinated historical memory
- Answers based on stale or low-confidence memory
```

Security rules:

```text
- Resolve client server-side only
- Filter all memory retrieval by client ownership where applicable
- Keep public knowledge memory separate from client-specific memory
- Log memory writes
- Store confidence and source counts
- Do not save unsupported speculation as analytical memory
- Do not expose raw private notes in public-facing answers
```

## Phased implementation plan

Do not build all memory layers at once.

### Phase 1 — Current context improvement

```text
- Better question router
- Better context builder
- Recent conversation summary
- Targeted article retrieval
- Source/date metadata in context
```

### Phase 2 — Knowledge memory

```text
- Upload priority documents
- Embed chunks
- Hybrid vector + keyword retrieval
- Inject top 5 to 8 chunks
- Track source names and sections
```

### Phase 3 — Analytical memory

```text
- Save daily summaries
- Save weekly briefs
- Save entity movement summaries
- Save narrative shift summaries
- Retrieve past summaries for comparison questions
```

### Phase 4 — Client preference memory

```text
- Watchlist-aware answers
- Saved preferences
- Recurring interests
- Preferred regions/entities
- Previous common questions
```

### Phase 5 — Expected-question intelligence

```text
- Analyst question templates
- Question pattern classification
- Suggested follow-ups
- Proactive what-to-watch logic
```

## Final mental model

```text
The model is the mouth.
The retriever is the memory.
The database is the evidence.
The context builder is the brainstem.
The system prompt is the discipline.
```

Making PULSE smarter is not only about changing the prompt.

It is about giving it the right evidence, in the right amount, at the right time.
