import OpenAI from 'openai'
import { createClient } from '@supabase/supabase-js'
import { extractKeywords } from '../lib/knowledge/extract-keywords'

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

async function embed(text: string): Promise<number[]> {
  const res = await openai.embeddings.create({
    model: 'text-embedding-3-small',
    input: text,
  })
  return res.data[0].embedding
}

interface HarnessResult {
  query: string
  status: string
  category?: string
  chunks?: number
  minimum?: number
  topScore?: string
  matchedBy?: string
  passVia?: string
  topSources?: string
  expectedEntities?: string
  keywords?: string
  error?: string
}

async function runHarness() {
  const { data: queries, error } = await supabase
    .from('retrieval_test_queries')
    .select('*')
    .order('topic_category')

  if (error || !queries) {
    console.error('Failed to load harness queries:', error)
    process.exit(1)
  }

  console.log(`\nRunning harness against ${queries.length} queries...\n`)

  let passed = 0
  let failed = 0
  const results: HarnessResult[] = []

  for (const q of queries) {
    try {
      const embedding = await embed(q.query_text)
      const keywords = await extractKeywords(q.query_text)

      const { data: chunks, error: rpcError } = await supabase.rpc(
        'match_knowledge_chunks',
        {
          query_embedding: embedding,
          query_keywords: keywords,
          match_count: 10,
        }
      )

      if (rpcError) {
        results.push({ query: q.query_text, status: 'ERROR', error: rpcError.message })
        failed++
        continue
      }

      const returnedSources = [...new Set(((chunks || []) as Array<Record<string, unknown>>).map((c) => String(c.source_title ?? '')))]
      const chunkCount = chunks?.length || 0
      const topScore = chunks?.[0]?.rrf_score || 0
      const topMatchedBy = chunks?.[0]?.matched_by || 'none'

      const expectedEntities: string[] = q.expected_entities || []

      // (a) expected entity name appears in any returned source_title
      const entityInTitle = expectedEntities.some((e: string) =>
        returnedSources.some((s: string) => s?.toLowerCase().includes(e.toLowerCase()))
      )

      // (b) expected entity name appears in any returned content (first 200 chars)
      const entityInContent = expectedEntities.some((e: string) =>
        (chunks || []).some((c: Record<string, unknown>) =>
          String(c.content ?? '').substring(0, 200).toLowerCase().includes(e.toLowerCase())
        )
      )

      // (c) no entity check required
      const noEntityCheck = expectedEntities.length === 0

      // (d) category-specific correct-document check — for these categories the
      // authoritative document's title carries no party/person name, so match on
      // document type instead of entity name.
      const categoryDocMatch =
        (q.topic_category === 'electoral_results' &&
          returnedSources.some((s: string) => /iec|election/i.test(s || ''))) ||
        (q.topic_category === 'executive_address' &&
          returnedSources.some((s: string) => /nation|sona/i.test(s || ''))) ||
        (q.topic_category === 'fiscal_policy' &&
          returnedSources.some((s: string) => /budget/i.test(s || '')))

      const entityConditionMet = entityInTitle || entityInContent || noEntityCheck || categoryDocMatch
      const passVia = entityInTitle
        ? 'title'
        : entityInContent
        ? 'content'
        : noEntityCheck
        ? 'no-entity-check'
        : categoryDocMatch
        ? 'category-doc'
        : 'none'

      const meetsMinimum = chunkCount >= q.minimum_chunks_expected
      const pass = meetsMinimum && entityConditionMet

      if (pass) passed++
      else failed++

      results.push({
        query: q.query_text.substring(0, 80),
        category: q.topic_category,
        status: pass ? '✅ PASS' : '❌ FAIL',
        chunks: chunkCount,
        minimum: q.minimum_chunks_expected,
        topScore: topScore.toFixed(4),
        matchedBy: topMatchedBy,
        passVia: pass ? passVia : (!meetsMinimum ? 'below-minimum-chunks' : 'no-entity-or-doc-match'),
        topSources: returnedSources.slice(0, 3).join(' | '),
        expectedEntities: expectedEntities.join(', '),
        keywords,
      })

    } catch (err) {
      results.push({ query: q.query_text, status: 'ERROR', error: err instanceof Error ? err.message : String(err) })
      failed++
    }
  }

  console.log('═'.repeat(120))
  console.log('HARNESS RESULTS')
  console.log('═'.repeat(120))

  for (const r of results) {
    console.log(`\n${r.status} | ${r.category}`)
    console.log(`Query:    ${r.query}`)
    console.log(`Keywords: ${r.keywords}`)
    console.log(`Chunks:   ${r.chunks} (min: ${r.minimum}) | Top score: ${r.topScore} | Matched by: ${r.matchedBy}`)
    console.log(`Rule:     ${r.passVia}`)
    console.log(`Sources:  ${r.topSources}`)
    if (r.expectedEntities) console.log(`Expected: ${r.expectedEntities}`)
    if (r.error) console.log(`Error:    ${r.error}`)
  }

  console.log('\n' + '═'.repeat(120))
  console.log(`TOTAL: ${passed}/${queries.length} passed (${Math.round(passed/queries.length*100)}%)`)
  console.log(`Phase 1 gate: 80% required = ${Math.ceil(queries.length * 0.8)} queries must pass`)
  console.log(passed >= Math.ceil(queries.length * 0.8) ? '✅ PHASE 1 GATE: PASSED' : '❌ PHASE 1 GATE: FAILED')
  console.log('═'.repeat(120))
}

runHarness().catch(console.error)
