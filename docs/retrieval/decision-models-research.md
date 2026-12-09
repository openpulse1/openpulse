# Decision models for retrieval: research and R0 results (10 December 2026)

## What they are

Microsoft-Decision-1 and Microsoft-Decision-1.1 are Foundry "decision" models. They answer
typed questions about a `state` and return probabilities instead of text, through the
`/providers/microsoft/v1/systemone` API. Both are deployed on `openpulse1-api-resource`
(`Decision-1`, `Decision-1.1`, Global Standard). The price is USD 0.042 per million input
tokens, and output tokens are free.

TypeSafe's Jev uses the same API name (`systemone`), the same question types and the same
price. Microsoft's guide calls the model through TypeSafe's SDK. TypeSafe's documentation does
not name Microsoft, so treating the two as the same technology is an inference, not a
documented fact.

Question types:

- `noul`: is this true? Returns one probability.
- `choice`: which option? Returns a probability for each option, up to 255 options.
- `score`: how much? Uses ordered levels with descriptive labels. Labels that are only
  numbers performed badly in TypeSafe's tests.

Every question in a request is evaluated separately, against a state that is read once. The
context limit is 32k tokens per question.

## Guidance we applied

- Put the content in `state` as named fields, and refer to those fields by path in
  backticks, for example "Does `passage.text` state the facts needed to answer `question`?"
- Phrase each question so that a high value means yes. Ask one thing per question.
- The documented reranking pattern is one `noul` per question and passage pair, sorted by its
  probability. TypeSafe's legal-retrieval cookbook moved top-10 accuracy from 38% to 65% over
  a BM25 top 30.
- Noul thresholds start at 0.7 for yes and 0.3 for no. Do not fit a threshold to a handful
  of cases.
- Microsoft-Decision-1.1 is not supported as a Foundry evaluation judge. Decision-1 is.

## R0 results (112 frozen questions, live hybrid candidates, read-only)

| Reranker | Hit@5 | Hit@10 | MRR | Requests | Input tokens |
|---|---|---|---|---|---|
| None (live hybrid) | 0.76 | 0.82 | 0.64 | — | — |
| noul v1, top 50, Decision-1.1 | 0.85 | 0.87 | 0.77 | 4,421 | 3.44M |
| noul v2 (path-referenced), top 50, Decision-1.1 | 0.85 | 0.87 | 0.76 | 4,421 | 3.56M |
| score v1 (4 descriptive levels), top 50, Decision-1.1 | 0.86 | 0.87 | 0.76 | 4,421 | 3.63M |
| noul v2, top 50, Decision-1 | 0.85 | 0.88 | 0.74 | 4,421 | 3.58M |
| **batched: one request per question, top 20, Decision-1.1** | **0.85** | **0.86** | **0.76** | **112** | **1.70M** |

Every variant lands within 0.02 of the others. The wording of the question does not limit
quality. The candidate pool does: a correct chunk is in the top 50 for 98 of 112 questions,
and in the top 20 for 96. The batched form keeps the quality with one request per question
and half the tokens. That is about USD 0.0006 per PULSE question.

### Noise floor (batched, top 20)

| Probability floor | Keeps a correct chunk | Chunks sent per question | Correct share of sent |
|---|---|---|---|
| none | 0.86 | 10.0 | 0.18 |
| 0.1 | 0.83 | 3.1 | 0.47 |
| 0.3 | 0.79 | 2.3 | 0.55 |
| 0.5 | 0.77 | 1.8 | 0.64 |

A floor of 0.1 sends about a third of the chunks, with nearly three times the correct share,
and loses 3 points of coverage. Any floor must be chosen together with the answer-level
checks (R1), not from this table alone.

## Recommendation

Add a batched Decision rerank after `match_knowledge_chunks`. Take a top-20 shortlist, send
one request per question, sort by probability and apply a low floor. Keep the original order
as a fallback on any error. This is R2, with Decision-1.1 on Azure instead of Cohere on
Bedrock: it is cheaper and already deployed in South Africa North. The remaining gap (the
questions with no correct chunk in the shortlist) is for R5 (chunk headers and boilerplate)
and R6 (structured tables). AI Search with the semantic ranker is still to be measured on
the same set.
