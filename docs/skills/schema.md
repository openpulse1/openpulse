# Schema Skill

## Golden Rule
entity_mentions is always JSONB array of objects. Never a uuid array. Never a single score.

## Correct entity_mentions structure
```json
[
  {"entity_id": "uuid-here", "sentiment_score": 0.72, "confidence": 0.85},
  {"entity_id": "uuid-here", "sentiment_score": -0.45, "confidence": 0.91}
]
```

## Entity Keywords Array
Keywords determine what content gets captured. More keywords = more coverage.
Always include: full name, common abbreviation, leader names, common nicknames.

## Sentiment Score Range
-1.0 = maximally negative
0.0 = neutral
1.0 = maximally positive

## Confidence Thresholds
- News article clean text: up to 0.95
- Social post: up to 0.80
- YouTube transcript (auto-generated): cap at 0.40
- Keyword-only (no LLM): cap at 0.30

## classifier_stage Values
- unprocessed: just ingested
- keyword: stage 1 done
- llm: stage 2 done
