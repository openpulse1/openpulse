---
name: openpulse-cloud-spend-and-models
description: Which AI model OpenPulse uses for what, where each is hosted and billed, and how to watch cloud spend, credits and budgets on Azure and AWS. Use before provisioning, moving or deleting a model, adding a paid call, changing a budget, or answering "what does this cost".
---

# Cloud Spend and Models

## Model roster (4 Nov 2026; status = founder-reported live, configured in code, provisioned only, or planned)
| Use | Model | Host / region | Key | Status |
|---|---|---|---|---|
| PULSE answers, keyword extraction, backfill classifier | DeepSeek-V4.1-Flash | Azure Foundry `openpulse1-2-resource`, East US 2 (`lib/ai/deepseek.ts`) | backend `AZURE_OPENAI_API_KEY` | live; move to South Africa North pending founder decision |
| PULSE fallback | Gemini 2.5 Flash (`lib/ai/pulse-provider.ts`, `lib/ai/gemini.ts`) | Google | backend setting | configured for eligible failures; live fallback not separately verified |
| Embeddings | OpenAI `text-embedding-3-small` (1536) | OpenAI | `OPENAI_API_KEY` | live; never move |
| 3.7 entity decisions | Microsoft-Decision-1 | Foundry `openpulse1-api-resource`, South Africa North, Global Standard | Foundry key | provisioned; proposes only |
| Reranking | Cohere Rerank 3.5 `cohere.rerank-v3-5:0` | AWS Bedrock eu-central-1 (none in Cape Town) | Key Vault `openpulse-bedrock-rerank-*` | provisioned; shadow mode in 3.7 M1 |
| Deep analysis (Phase 7) | Claude Haiku 5.5 + gpt-6-luna | Bedrock af-south-1 global profile; Foundry South Africa North | — | planned; Anthropic use-case form not filed |
Preserve gpt-6.1-sol, gpt-6-luna and other deployments unless Lunga approves a scoped
change; Lunga said the non-PULSE models serve another project. Inventory every caller (code,
app settings, tool configs) before deleting or moving any deployment. Keyword extraction
uses DeepSeek (`lib/knowledge/extract-keywords.ts`); the retained Groq adapter is not
evidence of an active caller.

## Spend controls
- These are dated observations; re-check before relying on them. Azure ~US$6.30/day for
  28 Oct–3 Nov (Cost Management, before the backup jobs and registry). Biggest: PostgreSQL,
  Redis, App Service. Credits (US$4,000) expire 18 Mar 2027 (Microsoft for Startups). The
  handoff records 3 of the 5 services needed for milestone 3 above US$1/day; don't
  provision or keep resources just to chase the milestone. A third-party Marketplace model
  (Claude via Foundry) was not covered by credits — invoice G189886767.
- AWS: budgets `openpulse-monthly-50-usd` (50/80/100% actual, 100% forecast) and
  `openpulse-bedrock-rerank-10-usd` (50/100%) e-mail openpulse1@gmail.com. Budgets alert;
  they do not stop spend.
- No Supabase spend, ever. Don't raise the Azure invoice unless Lunga does.
- Per-resource Azure cost: Cost Management query API grouped by ResourceGroupName,
  ServiceName, ResourceId; AWS: `aws ce get-cost-and-usage` by SERVICE.

## Rules
- Every paid call or evaluation run has an approved cap (calls, US$) before it starts;
  credits or "net zero" are not usage evidence — count gross units.
- Before deploying or moving a model: check its deployment type and supported processing
  regions, data-handling terms, quota and billing route (first-party vs Marketplace) from
  current sources; a resource's region does not by itself fix where requests are processed.
  Count retries and fallbacks inside the approved cap.
- Deleting or moving a deployment changes callers' endpoints and keys: list callers first
  and keep unaffected bindings.
