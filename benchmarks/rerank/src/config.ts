/**
 * Fixed benchmark configuration. Every value here is either documented by AWS
 * (cited) or a deliberate harness bound (labelled as such). Nothing is read from
 * the application's environment, and no production credential is used.
 */

/** Amazon Bedrock model identifier, as listed by ListFoundationModels. */
export const MODEL_ID = 'cohere.rerank-v3-5:0';

/**
 * us-east-1: Cohere Rerank 3.5 is supported there for the Rerank API
 * (docs: "Supported Regions and models for reranking"), and production
 * functions serve from iad1, which is in that Region.
 */
export const REGION = 'us-east-1';

/** Format from the AWS "Use a reranker model" Node.js example. */
export const MODEL_ARN = `arn:aws:bedrock:${REGION}::foundation-model/${MODEL_ID}`;

/** Documented Rerank API limits (API_agent-runtime_Rerank, RerankTextDocument,
 *  BedrockRerankingConfiguration). */
export const API_LIMITS = {
  queries: 1,                // "Array Members: Fixed number of 1 item."
  sourcesMin: 1,             // "Minimum number of 1 item."
  sourcesMax: 1_000,         // "Maximum number of 1000 items."
  textMinChars: 1,           // RerankTextDocument.text "Minimum length of 1."
  textMaxChars: 32_000,      // RerankTextDocument.text "Maximum length of 32000."
  numberOfResultsMin: 1,
  numberOfResultsMax: 1_000,
} as const;

/** Harness bounds, stricter than the API, chosen so a request's billing bound
 *  stays small and computable. Not AWS limits. */
export const HARNESS_LIMITS = {
  /** Candidate pools are at most two retrieval results of fifty. */
  maxSources: 100,
  /** Query text, in UTF-8 bytes. Must leave room in every 500-token chunk. */
  maxQueryBytes: 400,
  /** Document text (title + passage window), in UTF-8 bytes. */
  maxDocumentBytes: 1_200,
} as const;

/**
 * Published pricing (aws.amazon.com/bedrock/pricing, Cohere Rerank 3.5):
 * "$2.00 per 1,000 queries"; "a query can contain up to 100 document chunks";
 * "each document can only contain upto 500 tokens (inclusive of the query and
 * document's total tokens)". Marketplace offer term: $0.002 per search unit.
 */
export const PRICING = {
  usdPerSearchUnit: 0.002,
  chunksPerSearchUnit: 100,
  tokensPerChunk: 500,
} as const;

/**
 * NOT DOCUMENTED BY AWS OR COHERE — the one assumption the billing bound rests
 * on. The tokenizer is not published, so tokens are bounded by UTF-8 bytes
 * (a byte-level or byte-fallback tokenizer cannot emit more tokens than bytes)
 * plus a per-chunk allowance for special tokens. Characters/4 is never used.
 * The first live batch is reconciled against billing to test this assumption.
 */
export const TOKEN_BOUND_ASSUMPTION = {
  tokensPerUtf8Byte: 1,
  specialTokensPerChunk: 16,
} as const;

/** Spend cap, in search units. The harness refuses any attempt whose bound
 *  would take the ledger past it. */
export const SPEND = {
  hardMaxUnits: 500,
} as const;

/**
 * Deadlines. The local deadline governs benchmark calls from this machine.
 * The production budget is PROVISIONAL: it has not been measured from iad1 and
 * nothing here may be reported as meeting it.
 */
export const DEADLINES = {
  localCallMs: 3_000,
  productionP95BudgetMs: 1_000,
  productionBudgetStatus: 'provisional_unmeasured_from_deployment_region',
} as const;

/** Live-run gate. All must be present, and the preflight must pass. */
export const LIVE_GATE_ENV = {
  live: 'RERANK_LIVE',
  agreementConfirmed: 'RERANK_AGREEMENT_CONFIRMED',
  capUnits: 'RERANK_SPEND_CAP_UNITS',
} as const;

/** The released baseline D0 is read from, by exact commit. Production is
 *  serving this commit (verified 2026-09-11), so D0 cannot drift from it. */
export const D0_REF = '970d1fed91d1afdff53fbea0ff27006276cd1f73';
/** lib/ai/agent-context.ts at D0_REF, frozen as frozen/d0-agent-context.ts.txt.
 *  Git blob id d0dfd5d8a6f945c7a9f65d2723678d8e1fe5447e, verified against the
 *  commit when frozen; loaded only if its SHA-256 still matches. */
export const D0_AGENT_CONTEXT_SHA256 = 'e371de9c159bae1605f81c74b0a6ec0da177d3a752d09ae75dc3e38a3c489a28';
